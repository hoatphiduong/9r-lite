// OpenAI chat completions ⇄ Codex (ChatGPT backend Responses API).
// The executor always asks the upstream for a stream; JSON clients are
// assembled from the same chunks by the gateway.

import { sseEvents } from "./sse";
import type { ChunkState } from "./stream";

type Any = Record<string, any>;

const textOf = (blocks: Any[]): string =>
  blocks
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("");

function messageItem(role: "user" | "assistant", text: string) {
  return { role, content: [{ type: role === "assistant" ? "output_text" : "input_text", text }] };
}

export function openAIToCodexRequest(body: Any, upstreamModel: string): Any {
  const messages: Any[] = Array.isArray(body.messages) ? body.messages : [];
  const systemParts: string[] = [];
  const input: Any[] = [];

  for (const msg of messages) {
    if (msg.role === "system" || msg.role === "developer") {
      systemParts.push(typeof msg.content === "string" ? msg.content : textOf(msg.content ?? []));
      continue;
    }
    if (msg.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: msg.tool_call_id ?? "",
        output: typeof msg.content === "string" ? msg.content : textOf(msg.content ?? []),
      });
      continue;
    }
    const text = typeof msg.content === "string" ? msg.content : textOf(msg.content ?? []);
    if (msg.role === "assistant") {
      if (text) input.push(messageItem("assistant", text));
      for (const call of msg.tool_calls ?? []) {
        input.push({
          type: "function_call",
          call_id: call?.id ?? "",
          name: call?.function?.name ?? "",
          arguments: call?.function?.arguments || "{}",
        });
      }
      continue;
    }
    input.push(messageItem("user", text));
  }

  const out: Any = { model: upstreamModel, input, stream: true, store: false };
  if (systemParts.length) out.instructions = systemParts.join("\n\n");

  if (Array.isArray(body.tools) && body.tools.length) {
    const tools = body.tools
      .filter((t: Any) => t?.type === "function" && t.function?.name)
      .map((t: Any) => ({
        type: "function",
        name: t.function.name,
        description: t.function.description,
        parameters: t.function.parameters ?? { type: "object", properties: {} },
      }));
    if (tools.length) out.tools = tools;
  }
  const choice = body.tool_choice;
  if (choice === "auto" || choice === "none" || choice === "required") out.tool_choice = choice;
  else if (choice?.type === "function" && choice.function?.name) {
    out.tool_choice = { type: "function", name: choice.function.name };
  }
  if (typeof body.parallel_tool_calls === "boolean") out.parallel_tool_calls = body.parallel_tool_calls;
  if (typeof body.temperature === "number") out.temperature = body.temperature;
  if (typeof body.top_p === "number") out.top_p = body.top_p;
  const maxTokens = body.max_tokens ?? body.max_completion_tokens;
  if (typeof maxTokens === "number") out.max_output_tokens = maxTokens;
  return out;
}

function chunkBase(id: string, model: string) {
  return { id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model };
}

/** Responses API SSE → OpenAI chat chunks. */
export async function* codexChunks(
  stream: ReadableStream<Uint8Array>,
  model: string,
  state: ChunkState
): AsyncGenerator<Any> {
  const id = `chatcmpl-${crypto.randomUUID()}`;
  const base = () => chunkBase(id, model);
  let sawRole = false;
  let sawTool = false;
  let finished = false;
  const toolIndex = new Map<string, number>();
  let nextTool = 0;

  const roleChunk = () => {
    sawRole = true;
    return { ...base(), choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] };
  };

  for await (const event of sseEvents(stream)) {
    const type = String(event.type ?? "");
    if (type === "response.created") {
      if (!sawRole) yield roleChunk();
      continue;
    }
    if (type === "response.output_item.added") {
      const item = event.item as Any;
      if (item?.type === "function_call") {
        const idx = nextTool++;
        toolIndex.set(String(item.id ?? item.call_id ?? idx), idx);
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
                    index: idx,
                    id: item.call_id ?? item.id ?? `call_${idx}`,
                    type: "function",
                    function: { name: item.name ?? "", arguments: "" },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        };
      }
      continue;
    }
    if (type === "response.output_text.delta") {
      if (!sawRole) yield roleChunk();
      const delta = typeof event.delta === "string" ? event.delta : "";
      if (delta) yield { ...base(), choices: [{ index: 0, delta: { content: delta }, finish_reason: null }] };
      continue;
    }
    if (type === "response.function_call_arguments.delta") {
      const idx = toolIndex.get(String(event.item_id ?? "")) ?? 0;
      const delta = typeof event.delta === "string" ? event.delta : "";
      if (delta) {
        yield {
          ...base(),
          choices: [{ index: 0, delta: { tool_calls: [{ index: idx, function: { arguments: delta } }] }, finish_reason: null }],
        };
      }
      continue;
    }
    if (type === "response.completed" || type === "response.incomplete") {
      const res = (event.response ?? {}) as Any;
      const u = res.usage ?? {};
      state.usage = {
        prompt: Number(u.input_tokens) || 0,
        completion: Number(u.output_tokens) || 0,
        cached: Number(u.input_tokens_details?.cached_tokens) || 0,
      };
      const hasTool =
        sawTool || (Array.isArray(res.output) && res.output.some((item: Any) => item?.type === "function_call"));
      const status = res.status ?? (type === "response.incomplete" ? "incomplete" : "completed");
      state.finishReason = status === "incomplete" ? "length" : hasTool ? "tool_calls" : "stop";
      finished = true;
      yield {
        ...base(),
        choices: [{ index: 0, delta: {}, finish_reason: state.finishReason }],
        usage: {
          prompt_tokens: state.usage.prompt,
          completion_tokens: state.usage.completion,
          total_tokens: state.usage.prompt + state.usage.completion,
        },
      };
      continue;
    }
    if (type === "response.failed") {
      throw new Error(((event.response as Any)?.error?.message as string) ?? "Codex upstream failed.");
    }
    if (type === "error") {
      const err = event.error as Any;
      throw new Error(err?.message ?? (typeof event.message === "string" ? event.message : "Codex stream error."));
    }
  }

  if (!finished) {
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
}
