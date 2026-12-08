// Shared SSE plumbing + token estimation for the translator matrix.

export type Usage = { prompt: number; completion: number; cached: number };

/** Rough token estimate: ~4 chars per token for English/code. */
export function estimateText(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export function estimateMessagesTokens(messages: unknown): number {
  let total = 0;
  const walk = (v: unknown) => {
    if (typeof v === "string") total += v.length;
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v as Record<string, unknown>).forEach(walk);
  };
  walk(messages);
  return Math.max(1, Math.ceil(total / 4));
}

/** Parse an SSE byte stream into JSON payloads (skips [DONE] and non-data lines). */
export async function* sseEvents(
  stream: ReadableStream<Uint8Array>
): AsyncGenerator<Record<string, unknown>> {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let buf = "";

  const drain = function* (): Generator<Record<string, unknown>> {
    let idx: number;
    while ((idx = buf.indexOf("\n\n")) >= 0) {
      const raw = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const dataLines = raw
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim());
      const data = dataLines.join("");
      if (!data || data === "[DONE]") continue;
      try {
        yield JSON.parse(data) as Record<string, unknown>;
      } catch {
        // ignore malformed keep-alive lines
      }
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      // Upstreams that speak CRLF (or a lone CR) must still split on blank lines.
      if (buf.includes("\r")) buf = buf.replace(/\r\n?/g, "\n");
      yield* drain();
    }
    // A final event that ends at EOF without a trailing blank line.
    buf += dec.decode();
    if (buf.includes("\r")) buf = buf.replace(/\r\n?/g, "\n");
    if (buf.trim()) {
      buf += "\n\n";
      yield* drain();
    }
  } finally {
    reader.releaseLock();
  }
}

export function sseStream(
  make: (emit: (payload: unknown, event?: string) => void) => Promise<void>
): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    async start(controller) {
      const emit = (payload: unknown, event?: string) => {
        const json = typeof payload === "string" ? payload : JSON.stringify(payload);
        controller.enqueue(enc.encode(`${event ? `event: ${event}\n` : ""}data: ${json}\n\n`));
      };
      try {
        await make(emit);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        try {
          emit({ type: "error", error: { type: "api_error", message } }, "error");
        } catch {
          // client already disconnected
        }
      } finally {
        try {
          controller.close();
        } catch {
          // already closed or canceled
        }
      }
    },
  });
}

export const SSE_HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-cache",
  "x-accel-buffering": "no",
};
