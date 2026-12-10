import { basePricing } from "../src/server/providers/registry";

const check = (name: string, ok: boolean, detail?: unknown) => {
  if (!ok) throw new Error(`${name}: ${JSON.stringify(detail)}`);
  console.log(`ok ${name}`);
};

// Upstream catalog ids carry route prefixes, date stamps and a free suffix;
// the price table must still find the list price behind them.
check("dated compatible id keeps its list price", basePricing("deepseek-v4-1-flash-1017").input === 270_000, basePricing("deepseek-v4-1-flash-1017"));
check(
  "prefixed free variant keeps its list price",
  basePricing("deepseek/deepseek-v4.1-flash-1017-free").input === 270_000,
  basePricing("deepseek/deepseek-v4.1-flash-1017-free")
);
check(":free suffix keeps its list price", basePricing("deepseek-v4.1-flash:free").input === 270_000, basePricing("deepseek-v4.1-flash:free"));
check("minimax price resolves", basePricing("MiniMax-M4").input === 300_000, basePricing("MiniMax-M4"));
check("unknown models stay unpriced", basePricing("totally-unknown-model").input === 0, basePricing("totally-unknown-model"));

console.log("unit-pricing PASS");
