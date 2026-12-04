// OpenAI chat completions ⇄ Antigravity (Google CloudCode streamGenerateContent).
// The CloudCode reply wraps a normal Gemini payload in { response: ... }.

import { sseEvents } from "./sse";
import { geminiChunkMapper, type ChunkState } from "./stream";
import { openAIToGeminiRequest } from "./openai-gemini";

type Any = Record<string, any>;

export function openAIToAntigravityRequest(body: Any, upstreamModel: string, project?: string): Any {
  const out: Any = { model: upstreamModel, request: openAIToGeminiRequest(body, upstreamModel) };
  if (project) out.project = project;
  return out;
}

/** CloudCode SSE → OpenAI chat chunks. */
export async function* antigravityChunks(
  stream: ReadableStream<Uint8Array>,
  model: string,
  state: ChunkState
): AsyncGenerator<Any> {
  const map = geminiChunkMapper(model, state);
  for await (const event of sseEvents(stream)) {
    if (event.error) {
      const err = event.error as Any;
      throw new Error(err?.message ?? "Antigravity stream error.");
    }
    const payload = (event.response ?? event) as Any;
    for (const chunk of map(payload)) yield chunk;
  }
}
