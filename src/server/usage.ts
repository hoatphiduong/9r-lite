// Usage recording: one row per attempt, cost from overrides or the static table.

import { db } from "./db";
import { basePricing, costMicro } from "./providers/registry";
import type { Usage } from "./translate/sse";

export type UsageStatus = "ok" | "error" | "aborted";

export function priceFor(provider: string | null, model: string | null) {
  if (provider && model) {
    const row = db
      .query(
        "SELECT input_micro_per_mtok AS i, output_micro_per_mtok AS o, cached_input_micro_per_mtok AS c FROM pricing_overrides WHERE provider = ? AND model = ?"
      )
      .get(provider, model) as { i: number | null; o: number | null; c: number | null } | null;
    if (row) {
      const base = basePricing(model);
      return { input: row.i ?? base.input, output: row.o ?? base.output, cached: row.c ?? base.cached };
    }
  }
  return basePricing(model ?? "");
}

export function recordUsage(opts: {
  provider: string | null;
  model: string | null;
  connectionId: string | null;
  apiKeyId: string | null;
  endpoint: string;
  usage: Usage | null;
  status: UsageStatus;
  meta?: Record<string, unknown>;
}): number {
  const price = priceFor(opts.provider, opts.model);
  const cost = opts.usage ? costMicro(price, opts.usage) : 0;
  const info = db.run(
    `INSERT INTO usage_history
       (ts, provider, model, connection_id, api_key_id, endpoint,
        prompt_tokens, completion_tokens, cached_tokens, cost_micro, status, meta)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      Date.now(),
      opts.provider,
      opts.model,
      opts.connectionId,
      opts.apiKeyId,
      opts.endpoint,
      opts.usage?.prompt ?? 0,
      opts.usage?.completion ?? 0,
      opts.usage?.cached ?? 0,
      cost,
      opts.status,
      JSON.stringify(opts.meta ?? {}),
    ]
  );
  return Number(info.lastInsertRowid);
}

/** One row per upstream attempt: which URL was called, sizes, status, error. */
export function recordRequestDetail(opts: {
  usageId: number | null;
  provider: string | null;
  model: string | null;
  connectionId: string | null;
  status: UsageStatus;
  data: Record<string, unknown>;
}) {
  db.run(
    "INSERT INTO request_details (id, ts, provider, model, connection_id, status, data, usage_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [
      crypto.randomUUID(),
      Date.now(),
      opts.provider,
      opts.model,
      opts.connectionId,
      opts.status,
      JSON.stringify(opts.data),
      opts.usageId,
    ]
  );
}

const estTokens = (text: string) => Math.max(1, Math.ceil(text.length / 4));

/** Estimate usage for streams where the upstream omitted token metadata. */
export function estimatedUsage(promptChars: number, completionChars: number): Usage {
  return {
    prompt: Math.max(1, Math.ceil(promptChars / 4)),
    completion: Math.max(1, Math.ceil(completionChars / 4)),
    cached: 0,
  };
}

export { estTokens };

/** Fold usage_history for a UTC day into usage_daily. */
export function rollupDay(dateKey: string): void {
  const start = Date.parse(`${dateKey}T00:00:00Z`);
  const end = start + 86_400_000;
  const rows = db
    .query(
      `SELECT provider, model, api_key_id,
              COUNT(*) AS requests,
              SUM(prompt_tokens) AS prompt, SUM(completion_tokens) AS completion,
              SUM(cached_tokens) AS cached, SUM(cost_micro) AS cost,
              SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) AS ok,
              SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS errors,
              SUM(CASE WHEN status = 'aborted' THEN 1 ELSE 0 END) AS aborted
         FROM usage_history WHERE ts >= ? AND ts < ?
        GROUP BY provider, model, api_key_id`
    )
    .all(start, end) as Record<string, unknown>[];
  db.run("INSERT OR REPLACE INTO usage_daily (date, data) VALUES (?, ?)", [
    dateKey,
    JSON.stringify({ generatedAt: Date.now(), rows }),
  ]);
}

export function rollupYesterday(): void {
  const d = new Date(Date.now() - 86_400_000);
  rollupDay(d.toISOString().slice(0, 10));
}
