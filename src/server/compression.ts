export type CompressionLevel = "standard" | "aggressive";
export type CompressionMode = "configured" | "local" | "aggressive" | "off";

type Limits = { threshold: number; head: number; tail: number };

const LIMITS: Record<CompressionLevel, Limits> = {
  standard: { threshold: 2400, head: 1200, tail: 600 },
  aggressive: { threshold: 1200, head: 600, tail: 300 },
};

export function compressionMode(value: string | undefined): CompressionMode {
  const normalized = (value ?? "").trim().toLowerCase();
  switch (normalized) {
    case "local":
    case "aggressive":
    case "off":
      return normalized;
    default:
      return "configured";
  }
}

function fencedSegments(text: string): { text: string; protected: boolean }[] | null {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const segments: { text: string; protected: boolean }[] = [];
  let fence: { marker: string; length: number } | null = null;
  let current = "";
  let currentProtected = false;

  for (const line of lines) {
    const match = line.match(/^\s*(`{3,}|~{3,})/);
    if (!fence && match) {
      if (current) segments.push({ text: current, protected: currentProtected });
      current = line;
      currentProtected = true;
      fence = { marker: match[1][0], length: match[1].length };
      continue;
    }
    if (fence) {
      current += line;
      const close = line.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence.marker && close[1].length >= fence.length) {
        segments.push({ text: current, protected: true });
        current = "";
        currentProtected = false;
        fence = null;
      }
      continue;
    }
    current += line;
  }

  if (fence) return null;
  if (current) segments.push({ text: current, protected: currentProtected });
  return segments;
}

function validJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function trimPlainText(text: string, limits: Limits): string | null {
  if (text.length <= limits.threshold) return text;
  let headEnd = Math.min(limits.head, text.length);
  const headNewline = text.lastIndexOf("\n", headEnd);
  if (headNewline >= Math.floor(limits.head / 2)) headEnd = headNewline + 1;
  let tailStart = Math.max(headEnd, text.length - limits.tail);
  const tailNewline = text.indexOf("\n", tailStart);
  if (tailNewline >= 0 && tailNewline - tailStart <= Math.floor(limits.tail / 2)) tailStart = tailNewline + 1;
  if (tailStart <= headEnd || text.length - headEnd - (text.length - tailStart) <= 0) return null;
  const removed = tailStart - headEnd;
  return `${text.slice(0, headEnd)}\n[… ${removed} characters elided by the token saver …]\n${text.slice(tailStart)}`;
}

export function compressToolResult(text: string, level: CompressionLevel = "standard"): string {
  const limits = LIMITS[level];
  if (text.length <= limits.threshold || validJson(text)) return text;
  const segments = fencedSegments(text);
  if (!segments) return text;
  const plain = segments.filter((segment) => !segment.protected);
  if (!plain.some((segment) => segment.text.length > limits.threshold)) return text;

  let compressed = false;
  const result = segments.map((segment) => {
    if (segment.protected) return segment.text;
    const trimmed = trimPlainText(segment.text, limits);
    if (trimmed === null) return segment.text;
    if (trimmed !== segment.text) compressed = true;
    return trimmed;
  });
  return compressed ? result.join("") : text;
}
