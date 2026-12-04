// Streaming translators, in two hops:
//   provider SSE ──► OpenAI chat.completion.chunk objects ──► client SSE (OpenAI or Claude)
import { sseEvents, type Usage } from "./sse";

type Any = Record<string, any>;

export type ChunkState = { usage: Usage | null; finishReason: string | null };

function chunkBase(id: string, model: string) {
  return { id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model };
}

/** OpenAI-compatible upstream: pass chunks through, keep usage, normalize model name. */
export async function* openAIChunks(
  stream: ReadableStream<Uint8Array>,
  model: string,
  state: ChunkState
): AsyncGenerator<Any> {
  const id = `chatcmpl-${crypto.randomUUID()}`;
  for await (const event of sseEvents(stream)) {
    const out = { ...event, ...chunkBase(id, model) };
    const usage = event.usage as Any;
    if (usage) {
      state.usage = {
        prompt: Number(usage.prompt_tokens) || 0,
        completion: Number(usage.completion_tokens) || 0,
        cached: Number(usage.prompt_tokens_details?.cached_tokens) || 0,
      };
    }
    const choices = event.choices as Any[] | undefined;
    const fr = choices?.[0]?.finish_reason;
    if (fr) state.finishReason = fr;
    yield out;
  }
}

const ANTHROPIC_STOP: Record<string, string> = {
  end_turn: "stop",
  max_tokens: "length",
  tool_use: "tool_calls",
  stop_sequence: "stop",
};

/** Anthropic Messages SSE → OpenAI chunks. */
export async function* claudeChunks(
  stream: ReadableStream<Uint8Array>,
  model: string,
  state: ChunkState
): AsyncGenerator<Any> {
  const id = `chatcmpl-${crypto.randomUUID()}`;
  const base = () => chunkBase(id, model);
  let toolIndex = -1;
  let sawRole = false;

  for await (const event of sseEvents(stream)) {
    const type = event.type as string;
    if (type === "message_start") {
      const usage = (event.message as Any)?.usage ?? {};
      state.usage = {
        prompt: (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
        completion: 0,
        cached: usage.cache_read_input_tokens ?? 0,
      };
      sawRole = true;
      yield { ...base(), choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] };
    } else if (type === "content_block_start") {
      const block = event.content_block as Any;
      if (block?.type === "tool_use") {
        toolIndex += 1;
        yield {
          ...base(),
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  { index: toolIndex, id: block.id, type: "function", function: { name: block.name, arguments: "" } },
                ],
              },
              finish_reason: null,
            },
          ],
        };
      }
    } else if (type === "content_block_delta") {
      const delta = event.delta as Any;
      if (delta?.type === "text_delta") {
        if (!sawRole) {
          sawRole = true;
          yield { ...base(), choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] };
        }
        yield { ...base(), choices: [{ index: 0, delta: { content: delta.text ?? "" }, finish_reason: null }] };
      } else if (delta?.type === "input_json_delta" && toolIndex >= 0) {
        yield {
          ...base(),
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: toolIndex, function: { arguments: delta.partial_json ?? "" } }] },
              finish_reason: null,
            },
          ],
        };
      }
    } else if (type === "message_delta") {
      const usage = (event.usage as Any) ?? {};
      if (state.usage) state.usage.completion = usage.output_tokens ?? state.usage.completion;
      state.finishReason = ANTHROPIC_STOP[(event.delta as Any)?.stop_reason ?? ""] ?? "stop";
      yield {
        ...base(),
        choices: [{ index: 0, delta: {}, finish_reason: state.finishReason }],
        usage: state.usage
          ? { prompt_tokens: state.usage.prompt, completion_tokens: state.usage.completion, total_tokens: state.usage.prompt + state.usage.completion }
          : undefined,
      };
    } else if (type === "error") {
      throw new Error((event.error as Any)?.message ?? "Upstream stream error");
    }
  }
}

const GEMINI_STOP: Record<string, string> = {
  STOP: "stop",
  MAX_TOKENS: "length",
  SAFETY: "content_filter",
  RECITATION: "content_filter",
};

/** Map one Gemini generateContent payload into zero or more OpenAI chunks. */
export function geminiChunkMapper(model: string, state: ChunkState) {
  const id = `chatcmpl-${crypto.randomUUID()}`;
  const base = () => chunkBase(id, model);
  let toolIndex = -1;
  let sawRole = false;

  return (payload: Any): Any[] => {
    const out: Any[] = [];
    const usage = payload.usageMetadata as Any;
    if (usage) {
      state.usage = {
        prompt: usage.promptTokenCount ?? 0,
        completion: usage.candidatesTokenCount ?? 0,
        cached: usage.cachedContentTokenCount ?? 0,
      };
    }
    const candidate = (payload.candidates as Any[])?.[0];
    if (!candidate) return out;
    for (const part of candidate.content?.parts ?? []) {
      if (typeof part?.text === "string" && part.text) {
        if (!sawRole) {
          sawRole = true;
          out.push({ ...base(), choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] });
        }
        out.push({ ...base(), choices: [{ index: 0, delta: { content: part.text }, finish_reason: null }] });
      } else if (part?.functionCall) {
        toolIndex += 1;
        if (!sawRole) {
          sawRole = true;
          out.push({ ...base(), choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] });
        }
        out.push({
          ...base(),
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: toolIndex,
                    id: `call_${toolIndex}_${crypto.randomUUID().slice(0, 8)}`,
                    type: "function",
                    function: { name: part.functionCall.name, arguments: JSON.stringify(part.functionCall.args ?? {}) },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
      }
    }
    if (candidate.finishReason) {
      state.finishReason = GEMINI_STOP[candidate.finishReason] ?? "stop";
      out.push({
        ...base(),
        choices: [{ index: 0, delta: {}, finish_reason: state.finishReason }],
        usage: state.usage
          ? { prompt_tokens: state.usage.prompt, completion_tokens: state.usage.completion, total_tokens: state.usage.prompt + state.usage.completion }
          : undefined,
      });
    }
    return out;
  };
}

/** Gemini streamGenerateContent (alt=sse) → OpenAI chunks. */
export async function* geminiChunks(
  stream: ReadableStream<Uint8Array>,
  model: string,
  state: ChunkState
): AsyncGenerator<Any> {
  const map = geminiChunkMapper(model, state);
  for await (const event of sseEvents(stream)) {
    for (const chunk of map(event)) yield chunk;
  }
}

export type AggregateResult = { content: string; toolCalls: Any[]; finishReason: string | null };

/** Fold OpenAI chunks into one assistant message (JSON clients of stream-only upstreams). */
export async function aggregateChunks(chunks: AsyncGenerator<Any>): Promise<AggregateResult> {
  let content = "";
  const calls = new Map<number, Any>();
  let finishReason: string | null = null;
  for await (const chunk of chunks) {
    const delta = chunk.choices?.[0]?.delta ?? {};
    if (typeof delta.content === "string") content += delta.content;
    for (const call of delta.tool_calls ?? []) {
      const idx = Number(call.index ?? 0);
      const cur = calls.get(idx) ?? { index: idx, id: undefined, type: "function", function: { name: "", arguments: "" } };
      if (call.id) cur.id = call.id;
      if (call.function?.name) cur.function.name = call.function.name;
      if (call.function?.arguments) cur.function.arguments += call.function.arguments;
      calls.set(idx, cur);
    }
    const fr = chunk.choices?.[0]?.finish_reason;
    if (fr) finishReason = fr;
  }
  return { content, toolCalls: [...calls.values()].sort((a, b) => a.index - b.index), finishReason };
}

const OPENAI_TO_CLAUDE_STOP: Record<string, string> = {
  stop: "end_turn",
  length: "max_tokens",
  tool_calls: "tool_use",
  content_filter: "end_turn",
};

/** OpenAI chunks → Anthropic Messages events (message_start … message_stop). */
export async function* openAIChunksToClaudeEvents(
  chunks: AsyncGenerator<Any>,
  opts: { model: string; estimatedPromptTokens: number; state: ChunkState }
): AsyncGenerator<Any> {
  const id = `msg_${crypto.randomUUID().replace(/-/g, "")}`;
  const start = Date.now();
  let blockOpen = false;
  let blockType: "text" | "tool" | null = null;
  let blockIndex = -1;
  const toolBlocks = new Map<number, number>(); // openai tool index -> claude block index

  const startBlock = (type: "text" | "tool", tool?: Any) => {
    blockIndex += 1;
    blockOpen = true;
    blockType = type;
    if (type === "text") {
      return { type: "content_block_start", index: blockIndex, content_block: { type: "text", text: "" } };
    }
    return {
      type: "content_block_start",
      index: blockIndex,
      content_block: { type: "tool_use", id: tool?.id ?? crypto.randomUUID(), name: tool?.function?.name ?? "", input: {} },
    };
  };
  const stopBlock = () => {
    if (!blockOpen) return null;
    blockOpen = false;
    blockType = null;
    return { type: "content_block_stop", index: blockIndex };
  };

  yield {
    type: "message_start",
    message: {
      id,
      type: "message",
      role: "assistant",
      model: opts.model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: opts.estimatedPromptTokens, output_tokens: 0 },
    },
  };

  let outputChars = 0;
  for await (const chunk of chunks) {
    const delta = chunk.choices?.[0]?.delta ?? {};
    if (typeof delta.content === "string" && delta.content) {
      if (!blockOpen || blockType !== "text") {
        const stop = stopBlock();
        if (stop) yield stop;
        yield startBlock("text");
      }
      outputChars += delta.content.length;
      yield { type: "content_block_delta", index: blockIndex, delta: { type: "text_delta", text: delta.content } };
    }
    for (const call of delta.tool_calls ?? []) {
      const key = call.index ?? 0;
      if (!toolBlocks.has(key)) {
        const stop = stopBlock();
        if (stop) yield stop;
        const startEvent = startBlock("tool", call);
        toolBlocks.set(key, blockIndex);
        yield startEvent;
      }
      if (call.function?.arguments) {
        outputChars += call.function.arguments.length;
        yield {
          type: "content_block_delta",
          index: toolBlocks.get(key),
          delta: { type: "input_json_delta", partial_json: call.function.arguments },
        };
      }
    }
    const fr = chunk.choices?.[0]?.finish_reason;
    if (fr) {
      const stop = stopBlock();
      if (stop) yield stop;
      const outputTokens = opts.state.usage?.completion || Math.max(1, Math.ceil(outputChars / 4));
      yield {
        type: "message_delta",
        delta: { stop_reason: OPENAI_TO_CLAUDE_STOP[fr] ?? "end_turn", stop_sequence: null },
        usage: { output_tokens: outputTokens },
      };
    }
  }

  if (blockOpen) yield { type: "content_block_stop", index: blockIndex };
  if (!opts.state.finishReason) {
    const outputTokens = opts.state.usage?.completion || Math.max(1, Math.ceil(outputChars / 4));
    yield { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: outputTokens } };
  }
  yield { type: "message_stop" };
  void start;
}
