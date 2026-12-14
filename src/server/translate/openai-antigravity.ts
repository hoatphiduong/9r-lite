// OpenAI chat completions ⇄ Antigravity (Google CloudCode streamGenerateContent).
// The CloudCode reply wraps a normal Gemini payload in { response: ... }.
// Requests carry the desktop Hub client identity the way 9router does it: an
// Antigravity system prompt, a numeric session id, and agent-style request ids
// plus labels. Google treats traffic without them as a third-party client.

import { createHash, randomUUID } from "node:crypto";
import { sseEvents } from "./sse";
import { geminiChunkMapper, type ChunkState } from "./stream";
import { openAIToGeminiRequest } from "./openai-gemini";

type Any = Record<string, any>;

const ANTIGRAVITY_IDENTITY =
  "You are Antigravity Agent, a powerful agentic AI coding assistant designed by the Google engineering team.\n" +
  "You are pair programming with a USER to solve their coding task. The task may require creating a new codebase, modifying or debugging an existing codebase, or simply answering a question.\n" +
  "The USER will send you requests, which you must always prioritize addressing. User requests are enclosed within <USER_REQUEST> tags.";

const MAX_OUTPUT_TOKENS = 64000;

// The (level) suffix on catalog entities only encodes thinking effort. Cloud
// Code resolves the stripped ids ("claude-sonnet-5-5-medium"); sending the
// suffix literally answers "Requested entity was not found." The effort
// travels in generationConfig.thinkingConfig instead (9router parity).
const EFFORT_TIERS = /^(minimal|low|medium|high|xhigh|max|ultra)$/;

export function splitEffort(model: string): { wireModel: string; level: string | null } {
  const m = model.match(/^(.*)\(([^()]+)\)\s*$/);
  if (!m) return { wireModel: model, level: null };
  const inner = m[2].trim().toLowerCase();
  return { wireModel: m[1].trim(), level: EFFORT_TIERS.test(inner) ? inner : null };
}

function numericSessionId(): string {
  const digest = createHash("sha256").update(`${randomUUID()}${Date.now()}`).digest();
  const n = digest.readBigUInt64BE(0) & 0x7fffffffffffffffn;
  return `-${n.toString()}`;
}

export function openAIToAntigravityRequest(body: Any, upstreamModel: string, project?: string): Any {
  const { wireModel, level } = splitEffort(upstreamModel);
  const request = openAIToGeminiRequest(body, wireModel);
  if (request.generationConfig) {
    const gc = request.generationConfig;
    // Gemini 4 rejects sampling params upstream.
    if (/gemini-4/i.test(wireModel)) {
      delete gc.temperature;
      delete gc.topP;
      delete gc.topK;
    }
    if (gc.maxOutputTokens > MAX_OUTPUT_TOKENS) gc.maxOutputTokens = MAX_OUTPUT_TOKENS;
  }
  if (level) {
    request.generationConfig = request.generationConfig ?? {};
    request.generationConfig.thinkingConfig = { thinkingLevel: level, includeThoughts: true };
  }
  const systemParts = Array.isArray(request.systemInstruction?.parts) ? request.systemInstruction.parts : [];
  const hasIdentity = systemParts.some(
    (p: Any) => typeof p?.text === "string" && p.text.includes("You are Antigravity")
  );
  if (!hasIdentity) request.systemInstruction = { role: "user", parts: [{ text: ANTIGRAVITY_IDENTITY }, ...systemParts] };
  else if (!request.systemInstruction.role) request.systemInstruction.role = "user";

  const contents = Array.isArray(request.contents) ? request.contents : [];
  // The IDE validates tool calls; Google distinguishes it from plain generateContent.
  if (Array.isArray(request.tools) && request.tools.length > 0) {
    request.toolConfig = { functionCallingConfig: { mode: "VALIDATED" } };
  }
  const step = Math.max(1, contents.length * 2 - 1);
  const conversationId = randomUUID();
  const trajectoryId = randomUUID();
  const usedClaude = String(/claude/i.test(wireModel));
  request.sessionId = numericSessionId();
  request.labels = {
    last_step_index: String(step - 1),
    trajectory_id: trajectoryId,
    used_claude: usedClaude,
    used_claude_conservative: usedClaude,
  };

  const out: Any = {
    model: wireModel,
    userAgent: "antigravity",
    requestId: `agent/${conversationId}/${Date.now()}/${trajectoryId}/${step}`,
    request,
  };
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
