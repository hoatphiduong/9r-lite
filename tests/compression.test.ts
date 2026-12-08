import { compressToolResult, compressionMode } from "../src/server/compression";

const check = (name: string, ok: boolean, detail?: unknown) => {
  if (!ok) throw new Error(`${name}: ${JSON.stringify(detail)}`);
  console.log(`ok ${name}`);
};

const code = `before ${"a".repeat(2600)}\n\n\`\`\`ts\n${"const exact = 1;\n".repeat(100)}\`\`\`\n\nafter ${"z".repeat(2600)}`;
const compressedCode = compressToolResult(code);
check("fenced code is preserved", compressedCode.includes(`\`\`\`ts\n${"const exact = 1;\n".repeat(100)}\`\`\``));
check("oversized prose is elided", compressedCode.includes("characters elided by the token saver"));

const json = JSON.stringify({ value: "x".repeat(4000), code: "function exact() {}" });
check("valid JSON is left intact", compressToolResult(json) === json);
const short = "short tool output";
check("short result is unchanged", compressToolResult(short) === short);

const aggressive = "a".repeat(700) + "\n" + "b".repeat(700) + "\n" + "c".repeat(700);
check("aggressive mode trims at its smaller threshold", compressToolResult(aggressive, "aggressive").includes("characters elided"));
check("standard mode leaves same content intact", compressToolResult(aggressive) === aggressive);
check("compression mode is whitelisted", compressionMode(" AGGRESSIVE ") === "aggressive" && compressionMode("https://invalid") === "configured");
