// OpenAI chat completions ⇄ Kiro (CodeWhisperer GenerateAssistantResponse).
// Kiro always answers with an SSE stream; the gateway assembles JSON clients.

import { sseEvents } from "./sse";
import type { ChunkState } from "./stream";

type Any = Record<string, any>;

const textOf = (blocks: Any[]): string =>
  blocks
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("");

const textContent = (content: unknown): string =>
  typeof content === "string" ? content : textOf(Array.isArray(content) ? content : []);

export function openAIToKiroRequest(body: Any, upstreamModel: string): Any {
  const messages: Any[] = Array.isArray(body.messages) ? body.messages : [];
  const systemParts: string[] = [];
  const history: Any[] = [];

  for (const msg of messages) {
    if (msg.role === "system" || msg.role === "developer") {
      systemParts.push(textContent(msg.content));
      continue;
    }
    if (msg.role === "assistant") {
      history.push({
        assistantResponseMessage: {
          content: textContent(msg.content),
          toolUses: (msg.tool_calls ?? []).map((call: Any, i: number) => {
            let input: Any = {};
            try {
              input = JSON.parse(call?.function?.arguments || "{}");
            } catch {
              input = {};
            }
            return { toolUseId: call?.id ?? `call_${i}`, name: call?.function?.name ?? "", input };
          }),
        },
      });
      continue;
    }
    if (msg.role === "tool") {
      history.push({
        userInputMessage: {
          content: "",
          modelId: upstreamModel,
          origin: "AI_EDITOR",
          userInputMessageContext: {
            toolResults: [
              {
                toolUseId: msg.tool_call_id ?? "",
                status: "success",
                content: [{ text: textContent(msg.content) }],
              },
            ],
          },
        },
      });
      continue;
    }
    history.push({
      userInputMessage: { content: textContent(msg.content), modelId: upstreamModel, origin: "AI_EDITOR" },
    });
  }

  let current = history.pop();
  if (!current?.userInputMessage) {
    if (current) history.push(current);
    current = { userInputMessage: { content: "", modelId: upstreamModel, origin: "AI_EDITOR" } };
  }
  const userMessage = current.userInputMessage;

  const systemText = systemParts.join("\n\n").trim();
  if (systemText) userMessage.content = userMessage.content ? `${systemText}\n\n${userMessage.content}` : systemText;

  const tools = (Array.isArray(body.tools) ? body.tools : [])
    .filter((t: Any) => t?.type === "function" && t.function?.name)
    .map((t: Any) => ({
      toolSpecification: {
        name: t.function.name,
        description: t.function.description,
        inputSchema: { json: t.function.parameters ?? { type: "object", properties: {} } },
      },
    }));
  if (tools.length) {
    userMessage.userInputMessageContext = { ...(userMessage.userInputMessageContext ?? {}), tools };
  }

  return {
    conversationState: {
      chatTriggerType: "MANUAL",
      conversationId: crypto.randomUUID(),
      currentMessage: current,
      history: history.length ? history : undefined,
    },
  };
}

function chunkBase(id: string, model: string) {
  return { id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model };
}

/** CodeWhisperer SSE → OpenAI chat chunks (always closes with a finish chunk). */
export async function* kiroChunks(
  stream: ReadableStream<Uint8Array>,
  model: string,
  state: ChunkState
): AsyncGenerator<Any> {
  const id = `chatcmpl-${crypto.randomUUID()}`;
  const base = () => chunkBase(id, model);
  let sawRole = false;
  let toolIndex = -1;
  let sawTool = false;

  const roleChunk = () => {
    sawRole = true;
    return { ...base(), choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] };
  };

  for await (const event of sseEvents(stream)) {
    const content = (event.assistantResponseEvent as Any)?.content;
    if (typeof content === "string" && content) {
      if (!sawRole) yield roleChunk();
      yield { ...base(), choices: [{ index: 0, delta: { content }, finish_reason: null }] };
    }

    const usage = (event.messageMetadataEvent as Any)?.tokenUsage;
    if (usage) {
      const cached = Number(usage.cachedReadInputTokens ?? usage.cacheReadInputTokens) || 0;
      state.usage = {
        prompt: (Number(usage.uncachedInputTokens) || 0) + cached,
        completion: Number(usage.outputTokens) || 0,
        cached,
      };
    }

    const event2 = event.toolUseEvent as Any | undefined;
    const toolUse = event2?.toolUse ?? (event2?.name ? event2 : undefined);
    if (toolUse?.name) {
      toolIndex += 1;
      sawTool = true;
      if (!sawRole) yield roleChunk();
      yield {
        ...base(),
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: toolIndex,
                  id: toolUse.toolUseId ?? `call_${toolIndex}`,
                  type: "function",
                  function: { name: toolUse.name, arguments: JSON.stringify(toolUse.input ?? {}) },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      };
    }

    if (event.error || event.invalidStateEvent) {
      const err = (event.error ?? event.invalidStateEvent) as Any;
      throw new Error(err?.message ?? "Kiro stream error.");
    }
  }

  if (!sawRole) yield roleChunk();
  state.finishReason = state.finishReason ?? (sawTool ? "tool_calls" : "stop");
  yield {
    ...base(),
    choices: [{ index: 0, delta: {}, finish_reason: state.finishReason }],
    usage: state.usage
      ? {
          prompt_tokens: state.usage.prompt,
          completion_tokens: state.usage.completion,
          total_tokens: state.usage.prompt + state.usage.completion,
        }
      : undefined,
  };
}
