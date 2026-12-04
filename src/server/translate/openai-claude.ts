// OpenAI chat completions ⇄ Anthropic Messages.
// Hub format is OpenAI chat; every pair of formats is one converter + the hub.

type Any = Record<string, any>;

const textOf = (blocks: Any[]): string =>
  blocks
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("");

export function openAIToClaudeRequest(body: Any, upstreamModel: string): Any {
  const messages: Any[] = Array.isArray(body.messages) ? body.messages : [];
  const systemParts: string[] = [];
  const out: Any[] = [];
  const toolNames = new Map<string, string>();

  for (const msg of messages) {
    if (msg.role === "system" || msg.role === "developer") {
      systemParts.push(typeof msg.content === "string" ? msg.content : textOf(msg.content ?? []));
      continue;
    }
    if (msg.role === "tool") {
      const block = {
        type: "tool_result",
        tool_use_id: msg.tool_call_id,
        content: typeof msg.content === "string" ? msg.content : textOf(msg.content ?? []),
      };
      const prev = out[out.length - 1];
      if (prev && prev.role === "user" && Array.isArray(prev.content) && prev.content.every((b: Any) => b.type === "tool_result")) {
        prev.content.push(block);
      } else {
        out.push({ role: "user", content: [block] });
      }
      continue;
    }
    const blocks: Any[] = [];
    if (typeof msg.content === "string") {
      if (msg.content) blocks.push({ type: "text", text: msg.content });
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part?.type === "text") blocks.push({ type: "text", text: part.text ?? "" });
        else if (part?.type === "image_url") {
          const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url ?? "";
          const m = /^data:([^;]+);base64,(.*)$/.exec(url);
          blocks.push(
            m
              ? { type: "image", source: { type: "base64", media_type: m[1], data: m[2] } }
              : { type: "image", source: { type: "url", url } }
          );
        }
      }
    }
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
      if (!out.length && msg.role === "assistant") blocks.push({ type: "text", text: "" });
      for (const call of msg.tool_calls) {
        const name = call?.function?.name ?? "";
        toolNames.set(call?.id ?? "", name);
        let input: Any = {};
        try {
          input = JSON.parse(call?.function?.arguments || "{}");
        } catch {
          input = {};
        }
        blocks.push({ type: "tool_use", id: call?.id ?? crypto.randomUUID(), name, input });
      }
    }
    if (blocks.length === 0) blocks.push({ type: "text", text: "" });
    out.push({ role: msg.role === "assistant" ? "assistant" : "user", content: blocks });
  }

  const req: Any = {
    model: upstreamModel,
    max_tokens: body.max_tokens ?? body.max_completion_tokens ?? 4096,
    messages: out,
  };
  if (systemParts.length) req.system = systemParts.join("\n\n");
  if (typeof body.temperature === "number") req.temperature = body.temperature;
  if (typeof body.top_p === "number") req.top_p = body.top_p;
  if (body.stop) req.stop_sequences = Array.isArray(body.stop) ? body.stop : [body.stop];
  if (body.stream) req.stream = true;

  if (Array.isArray(body.tools) && body.tools.length) {
    req.tools = body.tools
      .filter((t: Any) => t?.type === "function" && t.function)
      .map((t: Any) => ({
        name: t.function.name,
        description: t.function.description,
        input_schema: t.function.parameters ?? { type: "object", properties: {} },
      }));
  }
  if (body.tool_choice !== undefined) {
    if (body.tool_choice === "auto") req.tool_choice = { type: "auto" };
    else if (body.tool_choice === "none") req.tool_choice = { type: "none" };
    else if (body.tool_choice === "required") req.tool_choice = { type: "any" };
    else if (body.tool_choice?.function?.name)
      req.tool_choice = { type: "tool", name: body.tool_choice.function.name };
  }
  return req;
}

export function claudeToOpenAIRequest(body: Any, upstreamModel: string): Any {
  const messages: Any[] = [];
  if (typeof body.system === "string" && body.system) {
    messages.push({ role: "system", content: body.system });
  } else if (Array.isArray(body.system)) {
    const text = textOf(body.system);
    if (text) messages.push({ role: "system", content: text });
  }

  for (const msg of body.messages ?? []) {
    if (msg.role === "assistant") {
      const blocks: Any[] = Array.isArray(msg.content) ? msg.content : [{ type: "text", text: String(msg.content ?? "") }];
      const text = textOf(blocks);
      const toolCalls = blocks
        .filter((b) => b?.type === "tool_use")
        .map((b) => ({
          id: b.id,
          type: "function",
          function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
        }));
      const out: Any = { role: "assistant", content: text };
      if (toolCalls.length) out.tool_calls = toolCalls;
      if (text || toolCalls.length) messages.push(out);
      continue;
    }
    const blocks: Any[] = Array.isArray(msg.content) ? msg.content : [{ type: "text", text: String(msg.content ?? "") }];
    const parts: Any[] = [];
    for (const b of blocks) {
      if (b?.type === "text" && b.text) parts.push({ type: "text", text: b.text });
      else if (b?.type === "image" && b.source?.type === "base64") {
        parts.push({
          type: "image_url",
          image_url: { url: `data:${b.source.media_type};base64,${b.source.data}` },
        });
      } else if (b?.type === "image" && b.source?.type === "url") {
        parts.push({ type: "image_url", image_url: { url: b.source.url } });
      } else if (b?.type === "tool_result") {
        const text =
          typeof b.content === "string" ? b.content : textOf(b.content ?? []) || JSON.stringify(b.content ?? "");
        messages.push({ role: "tool", tool_call_id: b.tool_use_id, content: text });
      }
    }
    if (parts.length) {
      messages.push({ role: "user", content: parts.length === 1 && parts[0].type === "text" ? parts[0].text : parts });
    }
  }

  const req: Any = {
    model: upstreamModel,
    messages,
    max_tokens: body.max_tokens ?? 4096,
  };
  if (typeof body.temperature === "number") req.temperature = body.temperature;
  if (typeof body.top_p === "number") req.top_p = body.top_p;
  if (body.stop_sequences) req.stop = body.stop_sequences;
  if (body.stream) req.stream = true;
  if (Array.isArray(body.tools) && body.tools.length) {
    req.tools = body.tools.map((t: Any) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.input_schema },
    }));
  }
  if (body.tool_choice) {
    if (body.tool_choice.type === "auto") req.tool_choice = "auto";
    else if (body.tool_choice.type === "any") req.tool_choice = "required";
    else if (body.tool_choice.type === "tool") req.tool_choice = { type: "function", function: { name: body.tool_choice.name } };
  }
  return req;
}

const STOP_TO_OPENAI: Record<string, string> = {
  end_turn: "stop",
  max_tokens: "length",
  tool_use: "tool_calls",
  stop_sequence: "stop",
};
const STOP_TO_CLAUDE: Record<string, string> = {
  stop: "end_turn",
  length: "max_tokens",
  tool_calls: "tool_use",
  content_filter: "end_turn",
  function_call: "tool_use",
};

export function claudeResponseToOpenAI(json: Any, model: string) {
  const content: Any[] = Array.isArray(json.content) ? json.content : [];
  const text = textOf(content);
  const toolCalls = content
    .filter((b) => b?.type === "tool_use")
    .map((b) => ({
      id: b.id,
      type: "function",
      function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
    }));
  const usage = json.usage ?? {};
  return {
    id: json.id ?? `chatcmpl-${crypto.randomUUID()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: text || null, tool_calls: toolCalls.length ? toolCalls : undefined },
        finish_reason: STOP_TO_OPENAI[json.stop_reason ?? ""] ?? "stop",
      },
    ],
    usage: {
      prompt_tokens:
        (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
      completion_tokens: usage.output_tokens ?? 0,
      total_tokens:
        (usage.input_tokens ?? 0) +
        (usage.cache_read_input_tokens ?? 0) +
        (usage.cache_creation_input_tokens ?? 0) +
        (usage.output_tokens ?? 0),
      prompt_tokens_details: { cached_tokens: usage.cache_read_input_tokens ?? 0 },
    },
  };
}

export function openAIResponseToClaude(json: Any, model: string) {
  const choice = json.choices?.[0];
  const message = choice?.message ?? {};
  const content: Any[] = [];
  if (typeof message.content === "string" && message.content) {
    content.push({ type: "text", text: message.content });
  }
  for (const call of message.tool_calls ?? []) {
    let input: Any = {};
    try {
      input = JSON.parse(call?.function?.arguments || "{}");
    } catch {
      input = {};
    }
    content.push({ type: "tool_use", id: call.id ?? crypto.randomUUID(), name: call.function?.name ?? "", input });
  }
  if (content.length === 0) content.push({ type: "text", text: "" });
  const usage = json.usage ?? {};
  return {
    id: json.id ?? `msg_${crypto.randomUUID().replace(/-/g, "")}`,
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: STOP_TO_CLAUDE[choice?.finish_reason ?? ""] ?? "end_turn",
    stop_sequence: null,
    usage: {
      input_tokens: usage.prompt_tokens ?? 0,
      output_tokens: usage.completion_tokens ?? 0,
      cache_read_input_tokens: usage.prompt_tokens_details?.cached_tokens ?? 0,
    },
  };
}
