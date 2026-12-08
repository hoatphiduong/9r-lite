import { db } from "./db";
import { basePricing } from "./providers/registry";

export type ModelPrice = { input: number; output: number; cached: number };

export function effectivePricing(provider: string | null, model: string | null): { price: ModelPrice; known: boolean } {
  if (!model) return { price: { input: 0, output: 0, cached: 0 }, known: false };
  const base = basePricing(model);
  if (!provider) {
    return { price: base, known: base.input > 0 || base.output > 0 || base.cached > 0 };
  }
  const row = db
    .query(
      "SELECT input_micro_per_mtok AS i, output_micro_per_mtok AS o, cached_input_micro_per_mtok AS c FROM pricing_overrides WHERE provider = ? AND model = ?"
    )
    .get(provider, model) as { i: number | null; o: number | null; c: number | null } | null;
  if (!row) return { price: base, known: base.input > 0 || base.output > 0 || base.cached > 0 };
  const hasOverride = row.i !== null || row.o !== null || row.c !== null;
  return {
    price: { input: row.i ?? base.input, output: row.o ?? base.output, cached: row.c ?? base.cached },
    known: hasOverride || base.input > 0 || base.output > 0 || base.cached > 0,
  };
}
