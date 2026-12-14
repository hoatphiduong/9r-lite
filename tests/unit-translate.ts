// Unit checks for the translator matrix. Pure functions; no server needed.
import {
  openAIToClaudeRequest,
  claudeToOpenAIRequest,
  claudeResponseToOpenAI,
  openAIResponseToClaude,
} from "../src/server/translate/openai-claude";
import {
  openAIToGeminiRequest,
  geminiResponseToOpenAI,
  geminiUrl,
  toGeminiToolSchema,
} from "../src/server/translate/openai-gemini";
import {
  openAIChunks,
  claudeChunks,
  geminiChunks,
  openAIChunksToClaudeEvents,
  aggregateChunks,
  type ChunkState,
} from "../src/server/translate/stream";
import { openAIToCodexRequest, codexChunks } from "../src/server/translate/openai-codex";
import { openAIToKiroRequest, kiroChunks } from "../src/server/translate/openai-kiro";
import { openAIToAntigravityRequest, antigravityChunks } from "../src/server/translate/openai-antigravity";
import { grantAdjustedUpstream } from "../src/server/antigravity";
import { sseEvents, sseStream, estimateMessagesTokens } from "../src/server/translate/sse";

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) console.log(`  ok   ${name}`);
  else {
    failures++;
    console.error(`  FAIL ${name}`, detail ?? "");
  }
}

const streamOf = (text: string, chunkSize = 7) => {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += chunkSize) {
        controller.enqueue(bytes.slice(i, i + chunkSize));
      }
      controller.close();
    },
  });
};

const collect = async <T,>(gen: AsyncGenerator<T>): Promise<T[]> => {
  const out: T[] = [];
  for await (const item of gen) out.push(item);
  return out;
};

// ---------------------------------------------------------------- sse parsing
{
  const events = await collect(
    sseEvents(streamOf('data: {"a":1}\n\ndata: [DONE]\n\ndata: {"b":2}\n\n', 5))
  );
  check("sseEvents survives chunk boundaries", events.length === 2 && events[1].b === 2, events);
  check(
    "token estimate floors at one",
    estimateMessagesTokens([{ role: "user", content: "hi" }]) >= 1,
    estimateMessagesTokens("x")
  );
}

// ---------------------------------------------------------------- openai → claude request
{
  const req = openAIToClaudeRequest(
    {
      model: "claude-x",
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "Look:" },
        {
          role: "user",
          content: [
            { type: "text", text: "what is this" },
            { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
          ],
        },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"a"}' } },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: "file body" },
      ],
      max_tokens: 100,
      stop: "END",
      tools: [{ type: "function", function: { name: "read", parameters: { type: "object" } } }],
      tool_choice: "required",
    },
    "claude-up"
  );
  check("claude req model + max_tokens", req.model === "claude-up" && req.max_tokens === 100, req);
  check("claude req system extracted", req.system === "Be brief.", req.system);
  check(
    "claude req image became base64 source",
    req.messages[1].content[1].source.type === "base64" && req.messages[1].content[1].source.media_type === "image/png",
    req.messages[1]
  );
  const toolUse = req.messages[2].content.find((b: any) => b.type === "tool_use");
  check("claude req tool_use", toolUse?.name === "read" && toolUse?.input.path === "a", toolUse);
  const toolResult = req.messages[3].content[0];
  check(
    "claude req tool_result",
    req.messages[3].role === "user" && toolResult.type === "tool_result" && toolResult.content === "file body",
    req.messages[3]
  );
  check("claude req stop_sequences", Array.isArray(req.stop_sequences) && req.stop_sequences[0] === "END", req.stop_sequences);
  check("claude req tool_choice required→any", req.tool_choice?.type === "any", req.tool_choice);
}

// ---------------------------------------------------------------- claude → openai request
{
  const req = claudeToOpenAIRequest(
    {
      model: "claude-y",
      system: [{ type: "text", text: "Rules." }],
      messages: [
        { role: "user", content: "Hello" },
        {
          role: "assistant",
          content: [
            { type: "text", text: "Calling." },
            { type: "tool_use", id: "tu_1", name: "search", input: { q: "x" } },
          ],
        },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: "result!" }] },
      ],
      tools: [{ name: "search", description: "d", input_schema: { type: "object" } }],
      tool_choice: { type: "auto" },
      max_tokens: 55,
    },
    "openai-up"
  );
  check("openai req system first", req.messages[0].role === "system" && req.messages[0].content === "Rules.", req.messages[0]);
  const assistant = req.messages[2];
  check(
    "openai req assistant tool_calls",
    assistant.tool_calls?.[0]?.id === "tu_1" && JSON.parse(assistant.tool_calls[0].function.arguments).q === "x",
    assistant
  );
  const toolMsg = req.messages[3];
  check("openai req tool message", toolMsg.role === "tool" && toolMsg.tool_call_id === "tu_1" && toolMsg.content === "result!", toolMsg);
  check("openai req max_tokens", req.max_tokens === 55 && req.tool_choice === "auto", req);
}

// ---------------------------------------------------------------- responses
{
  const openai = claudeResponseToOpenAI(
    {
      id: "msg_1",
      content: [
        { type: "text", text: "Hi" },
        { type: "tool_use", id: "tu_9", name: "run", input: { cmd: "ls" } },
      ],
      stop_reason: "tool_use",
      usage: { input_tokens: 10, cache_read_input_tokens: 3, cache_creation_input_tokens: 1, output_tokens: 4 },
    },
    "claude-model"
  );
  check("claude→openai text + finish", openai.choices[0].message.content === "Hi" && openai.choices[0].finish_reason === "tool_calls", openai.choices[0]);
  check("claude→openai usage folded", openai.usage.prompt_tokens === 14 && openai.usage.prompt_tokens_details.cached_tokens === 3, openai.usage);
  check("claude→openai tool call", openai.choices[0].message.tool_calls?.[0]?.function?.name === "run", openai.choices[0].message);

  const claude = openAIResponseToClaude(
    {
      id: "chatcmpl-1",
      choices: [
        {
          message: {
            content: "Done",
            tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: '{"n":2}' } }],
          },
          finish_reason: "length",
        },
      ],
      usage: { prompt_tokens: 20, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 2 } },
    },
    "claude-model"
  );
  check(
    "openai→claude content blocks",
    claude.content[0].type === "text" && claude.content[1].type === "tool_use" && claude.content[1].input.n === 2,
    claude.content
  );
  check("openai→claude stop + usage", claude.stop_reason === "max_tokens" && claude.usage.input_tokens === 20 && claude.usage.cache_read_input_tokens === 2, claude);
}

// ---------------------------------------------------------------- gemini
{
  const req = openAIToGeminiRequest(
    {
      messages: [
        { role: "system", content: "Sys." },
        { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/jpeg;base64,BBBB" } }] },
      ],
      temperature: 0.2,
      stop: ["END"],
      tools: [{ type: "function", function: { name: "go", parameters: { type: "object" } } }],
    },
    "gemini-x"
  );
  check("gemini systemInstruction", req.systemInstruction.parts[0].text === "Sys.", req.systemInstruction);
  check("gemini inlineData", req.contents[0].parts[0].inlineData.mimeType === "image/jpeg", req.contents[0]);
  check("gemini generationConfig", req.generationConfig.temperature === 0.2 && req.generationConfig.stopSequences[0] === "END", req.generationConfig);
  check("gemini tool declarations", req.tools[0].functionDeclarations[0].name === "go", req.tools);

  // Qoder sends full JSON Schema in tool parameters; Cloud Code's Schema proto
  // rejects keywords it does not know ("$schema", "additionalProperties", ...).
  const qoderSchema = toGeminiToolSchema({
    $schema: "http://json-schema.org/draft-07/schema#",
    type: "object",
    additionalProperties: false,
    required: ["path", "depth"],
    properties: {
      path: { type: "string", description: "File path", $id: "path" },
      options: { $ref: "#/$defs/Options" },
      mode: { oneOf: [{ const: "fast" }, { const: "slow" }] },
      tags: { type: ["array", "null"], items: { type: "string" } },
      depth: { type: "integer", minimum: 1, exclusiveMaximum: 9 },
    },
    $defs: { Options: { type: "object", properties: { follow: { type: "boolean" } }, additionalProperties: false } },
  });
  const qoderSerialized = JSON.stringify(qoderSchema);
  check(
    "gemini tool schema drops JSON-Schema-only keywords",
    !qoderSerialized.includes("$schema") &&
      !qoderSerialized.includes("additionalProperties") &&
      !qoderSerialized.includes("$ref") &&
      !qoderSerialized.includes("exclusiveMaximum") &&
      !qoderSerialized.includes("oneOf"),
    qoderSchema
  );
  check(
    "gemini tool schema keeps the declared fields",
    qoderSchema.type === "object" &&
      qoderSchema.required?.join(",") === "path,depth" &&
      qoderSchema.properties.path.description === "File path" &&
      qoderSchema.properties.options.properties?.follow?.type === "boolean" &&
      qoderSchema.properties.tags.nullable === true &&
      qoderSchema.properties.tags.items.type === "string" &&
      qoderSchema.properties.depth.minimum === 1 &&
      qoderSchema.properties.mode.anyOf?.[0]?.enum?.[0] === "fast" &&
      qoderSchema.properties.mode.anyOf?.[1]?.enum?.[0] === "slow",
    qoderSchema
  );

  const res = geminiResponseToOpenAI(
    {
      candidates: [
        {
          content: { parts: [{ text: "hey" }, { functionCall: { name: "go", args: { a: 1 } } }] },
          finishReason: "STOP",
        },
      ],
      usageMetadata: { promptTokenCount: 6, candidatesTokenCount: 2, cachedContentTokenCount: 1 },
    },
    "gemini-x"
  );
  check(
    "gemini→openai text + tool",
    res.choices[0].message.content === "hey" && res.choices[0].message.tool_calls?.[0].function.name === "go",
    res.choices[0].message
  );
  check("gemini→openai usage", res.usage.prompt_tokens === 6 && res.usage.prompt_tokens_details.cached_tokens === 1, res.usage);
  check(
    "geminiUrl stream + key",
    geminiUrl("https://g.example/v1beta", "gemini-2.5-pro", true, "k1") ===
      "https://g.example/v1beta/gemini-2.5-pro:streamGenerateContent?alt=sse&key=k1",
    geminiUrl("https://g.example/v1beta", "gemini-2.5-pro", true, "k1")
  );
}

// ---------------------------------------------------------------- provider SSE → openai chunks
{
  const claudeSse = () =>
    sseStream(async (emit) => {
      emit({ type: "message_start", message: { usage: { input_tokens: 10, cache_read_input_tokens: 5 } } });
      emit({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      emit({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi" } });
      emit({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } });
      emit({ type: "message_stop" });
    });
  const state: ChunkState = { usage: null, finishReason: null };
  const chunks = await collect(claudeChunks(claudeSse(), "m", state));
  const last = chunks[chunks.length - 1];
  check("claude chunks carry usage/finish", state.usage?.prompt === 15 && state.usage?.completion === 3 && last.choices[0].finish_reason === "stop", state);
  check("claude chunks include content", chunks.some((c) => c.choices?.[0]?.delta?.content === "Hi"), chunks);

  const geminiSse = () =>
    sseStream(async (emit) => {
      emit({ usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 1, cachedContentTokenCount: 0 } });
      emit({ candidates: [{ content: { parts: [{ text: "yo" }] }, finishReason: "MAX_TOKENS" }] });
    });
  const gState: ChunkState = { usage: null, finishReason: null };
  const gChunks = await collect(geminiChunks(geminiSse(), "gm", gState));
  check("gemini chunks finish length", gState.finishReason === "length" && gState.usage?.prompt === 4, gState);

  const openaiSse = () =>
    sseStream(async (emit) => {
      emit({ choices: [{ index: 0, delta: { content: "x" }, finish_reason: null }] });
      emit({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 7, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 1 } } });
    });
  const oState: ChunkState = { usage: null, finishReason: null };
  const oChunks = await collect(openAIChunks(openaiSse(), "om", oState));
  check("openai passthrough keeps usage", oState.usage?.prompt === 7 && oState.usage?.cached === 1 && oChunks.length === 2, oState);
}

// ---------------------------------------------------------------- openai chunks → claude events
{
  async function* mockChunks() {
    yield { choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] };
    yield { choices: [{ index: 0, delta: { content: "Hel" }, finish_reason: null }] };
    yield { choices: [{ index: 0, delta: { content: "lo" }, finish_reason: null }] };
    yield { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2 } };
  }
  const state: ChunkState = { usage: { prompt: 5, completion: 2, cached: 0 }, finishReason: "stop" };
  const events = await collect(
    openAIChunksToClaudeEvents(mockChunks(), { model: "cm", estimatedPromptTokens: 5, state })
  );
  const types = events.map((e) => e.type);
  check("claude events start with message_start", types[0] === "message_start", types);
  check("claude events end with message_stop", types[types.length - 1] === "message_stop", types);
  check("one content_block_start/stop pair", types.filter((t) => t === "content_block_start").length === 1 && types.filter((t) => t === "content_block_stop").length === 1, types);
  const deltaMsg = events.find((e) => e.type === "message_delta");
  check("message_delta has stop_reason + usage", deltaMsg?.delta?.stop_reason === "end_turn" && deltaMsg?.usage?.output_tokens === 2, deltaMsg);
  const text = events
    .filter((e) => e.type === "content_block_delta")
    .map((e) => e.delta.text)
    .join("");
  check("text deltas reassemble", text === "Hello", text);

  async function* toolChunks() {
    yield {
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index: 0, id: "c9", function: { name: "do", arguments: '{"a"' } }] },
          finish_reason: null,
        },
      ],
    };
    yield { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: ":1}" } }] }, finish_reason: null }] };
    yield { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] };
  }
  const tState: ChunkState = { usage: null, finishReason: "tool_calls" };
  const tEvents = await collect(openAIChunksToClaudeEvents(toolChunks(), { model: "cm", estimatedPromptTokens: 3, state: tState }));
  const tTypes = tEvents.map((e) => e.type);
  const blockStart = tEvents.find((e) => e.type === "content_block_start");
  const json = tEvents
    .filter((e) => e.type === "content_block_delta")
    .map((e) => e.delta.partial_json)
    .join("");
  const tDelta = tEvents.find((e) => e.type === "message_delta");
  check("tool block is tool_use", blockStart?.content_block?.type === "tool_use" && blockStart?.content_block?.name === "do", blockStart);
  check("tool json reassembles", json === '{"a":1}', json);
  check("tool stop_reason tool_use", tDelta?.delta?.stop_reason === "tool_use", tDelta);
  check("tool block closed once", tTypes.filter((t) => t === "content_block_stop").length === 1, tTypes);
}

// ---------------------------------------------------------------- codex
{
  const req = openAIToCodexRequest(
    {
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "List files" },
        { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "ls", arguments: '{"dir":"/"}' } }] },
        { role: "tool", tool_call_id: "c1", content: "a.txt" },
      ],
      tools: [{ type: "function", function: { name: "ls", parameters: { type: "object" } } }],
      tool_choice: "required",
      max_tokens: 32,
    },
    "gpt-x"
  );
  check("codex req instructions + stream", req.instructions === "Be brief." && req.model === "gpt-x" && req.stream === true, req);
  check(
    "codex req function_call + output items",
    req.input.some((i: any) => i.type === "function_call" && i.name === "ls") &&
      req.input.some((i: any) => i.type === "function_call_output" && i.call_id === "c1" && i.output === "a.txt"),
    req.input
  );
  check("codex req tools flattened", req.tools?.[0]?.name === "ls" && req.tool_choice === "required" && req.max_output_tokens === 32, req);

  const stream = sseStream(async (emit) => {
    emit({ type: "response.created", response: { id: "r1" } });
    emit({ type: "response.output_text.delta", item_id: "m1", delta: "Hi" });
    emit({ type: "response.output_item.added", item: { id: "f1", type: "function_call", call_id: "call_1", name: "do" } });
    emit({ type: "response.function_call_arguments.delta", item_id: "f1", delta: '{"a":1}' });
    emit({
      type: "response.completed",
      response: { status: "completed", usage: { input_tokens: 9, output_tokens: 3, input_tokens_details: { cached_tokens: 2 } } },
    });
  });
  const state: ChunkState = { usage: null, finishReason: null };
  const chunks = await collect(codexChunks(stream, "cm", state));
  check("codex chunks usage + finish", state.usage?.prompt === 9 && state.usage?.cached === 2 && state.finishReason === "tool_calls", state);
  const text = chunks.map((c) => c.choices?.[0]?.delta?.content ?? "").join("");
  const args = chunks
    .map((c) => (c.choices?.[0]?.delta?.tool_calls ?? []).map((t: any) => t.function?.arguments ?? "").join(""))
    .join("");
  check("codex chunks text + tool args", text === "Hi" && args === '{"a":1}', { text, args });
  check(
    "codex chunks tool name",
    chunks.some((c) => c.choices?.[0]?.delta?.tool_calls?.[0]?.function?.name === "do"),
    chunks
  );
}

// ---------------------------------------------------------------- kiro
{
  const req = openAIToKiroRequest(
    {
      messages: [
        { role: "system", content: "Be terse." },
        { role: "user", content: "first" },
        { role: "assistant", content: "ok" },
        { role: "user", content: "now" },
      ],
    },
    "kiro-up"
  );
  check(
    "kiro req envelope",
    req.conversationState.chatTriggerType === "MANUAL" && typeof req.conversationState.conversationId === "string",
    req.conversationState
  );
  check(
    "kiro req system prepended to current",
    req.conversationState.currentMessage.userInputMessage.content === "Be terse.\n\nnow",
    req.conversationState.currentMessage
  );
  check(
    "kiro req history carried",
    req.conversationState.history?.[0]?.userInputMessage?.content === "first" &&
      req.conversationState.history?.[1]?.assistantResponseMessage?.content === "ok",
    req.conversationState.history
  );

  const stream = sseStream(async (emit) => {
    emit({ assistantResponseEvent: { content: "he" } });
    emit({ assistantResponseEvent: { content: "y" } });
    emit({ messageMetadataEvent: { tokenUsage: { uncachedInputTokens: 4, cachedReadInputTokens: 2, outputTokens: 3 } } });
  });
  const state: ChunkState = { usage: null, finishReason: null };
  const chunks = await collect(kiroChunks(stream, "km", state));
  const last = chunks[chunks.length - 1];
  const text = chunks.map((c) => c.choices?.[0]?.delta?.content ?? "").join("");
  check("kiro chunks usage folds cached", state.usage?.prompt === 6 && state.usage?.completion === 3, state.usage);
  check("kiro chunks finish stop", last.choices[0].finish_reason === "stop" && last.usage?.prompt_tokens === 6, last);
  check("kiro chunks text", text === "hey", text);
}

// ---------------------------------------------------------------- antigravity
{
  const req = openAIToAntigravityRequest({ messages: [{ role: "user", content: "yo" }] }, "gem-x", "proj-1");
  check(
    "antigravity req envelope",
    req.model === "gem-x" && req.project === "proj-1" && req.request.contents[0].parts[0].text === "yo",
    req
  );
  check(
    "antigravity req carries the IDE identity",
    req.userAgent === "antigravity" &&
      /^agent\/[0-9a-f-]{36}\/\d+\/[0-9a-f-]{36}\/1$/.test(req.requestId) &&
      /^-\d+$/.test(req.request.sessionId) &&
      req.request.labels?.trajectory_id === req.requestId.split("/")[3] &&
      req.request.labels?.last_step_index === "0" &&
      req.request.systemInstruction.parts[0].text.includes("You are Antigravity"),
    { requestId: req.requestId, labels: req.request.labels, sessionId: req.request.sessionId }
  );

  const ag4 = openAIToAntigravityRequest(
    { messages: [{ role: "user", content: "hi" }], temperature: 0.5, top_p: 0.9, max_tokens: 100000 },
    "gemini-4-hydrogen-high(high)"
  );
  check(
    "antigravity gemini-4 strips the effort suffix and sends it as thinkingConfig",
    ag4.model === "gemini-4-hydrogen-high" &&
      ag4.request.generationConfig.thinkingConfig?.thinkingLevel === "high" &&
      ag4.request.generationConfig.thinkingConfig?.includeThoughts === true,
    { model: ag4.model, gc: ag4.request.generationConfig }
  );
  check(
    "antigravity gemini-4 drops sampling and caps output",
    ag4.request.generationConfig.temperature === undefined &&
      ag4.request.generationConfig.topP === undefined &&
      ag4.request.generationConfig.maxOutputTokens === 64000,
    ag4.request.generationConfig
  );
  const agClaude = openAIToAntigravityRequest({ messages: [{ role: "user", content: "hi" }] }, "claude-sonnet-5-5-medium(medium)");
  check(
    "antigravity claude resolves the stripped entity with medium effort",
    agClaude.model === "claude-sonnet-5-5-medium" &&
      agClaude.request.generationConfig.thinkingConfig?.thinkingLevel === "medium" &&
      agClaude.request.generationConfig.thinkingConfig?.includeThoughts === true,
    { model: agClaude.model, gc: agClaude.request.generationConfig }
  );
  check(
    "antigravity claude labels the trajectory",
    agClaude.request.labels.used_claude === "true" && agClaude.request.labels.used_claude_conservative === "true",
    agClaude.request.labels
  );
  const agOpusHigh = openAIToAntigravityRequest({ messages: [{ role: "user", content: "hi" }] }, "claude-opus-5-5-high(high)");
  check(
    "antigravity claude tier entities keep their own effort",
    agOpusHigh.model === "claude-opus-5-5-high" &&
      agOpusHigh.request.generationConfig.thinkingConfig?.thinkingLevel === "high",
    { model: agOpusHigh.model, gc: agOpusHigh.request.generationConfig }
  );
  check(
    "granted exact entity is kept as configured",
    grantAdjustedUpstream("claude-opus-5-5-medium(medium)", ["claude-opus-5-5-medium", "gemini-4-argon-high"]) ===
      "claude-opus-5-5-medium(medium)"
  );
  check(
    "base claude resolves to the granted effort tier",
    grantAdjustedUpstream("claude-opus-5-5-medium(medium)", ["claude-opus-5-5-high"]) === "claude-opus-5-5-high(high)"
  );
  check(
    "a family absent from the grants keeps the configured entity",
    grantAdjustedUpstream("claude-opus-5-5-medium(medium)", ["gemini-4-argon-high"]) ===
      "claude-opus-5-5-medium(medium)"
  );
  check(
    "gemini families resolve the same way",
    grantAdjustedUpstream("gemini-4-hydrogen-high(high)", ["gemini-4-hydrogen-low"]) === "gemini-4-hydrogen-low(low)"
  );
  check(
    "a tiered entity name matches its plain family and keeps the effort",
    grantAdjustedUpstream("gemini-3.8-flash-medium(medium)", ["gemini-3.8-flash-tiered"]) ===
      "gemini-3.8-flash-tiered(medium)"
  );
  check(
    "tiered entities keep their own tier in the family comparison",
    grantAdjustedUpstream("gemini-4-hydrogen-high(high)", ["gemini-4-hydrogen-tiered-high"]) ===
      "gemini-4-hydrogen-tiered-high(high)"
  );
  check(
    "an exact tiered grant beats a plain family sibling",
    grantAdjustedUpstream("gemini-3.8-flash-tiered(high)", ["gemini-3.8-flash-tiered", "gemini-3.8-flash-high"]) ===
      "gemini-3.8-flash-tiered(high)"
  );
  check(
    "unknown grants fall back to the configured entity",
    grantAdjustedUpstream("claude-opus-5-5-medium(medium)", null) === "claude-opus-5-5-medium(medium)" &&
      grantAdjustedUpstream("claude-sonnet-4-6", ["claude-sonnet-4-6"]) === "claude-sonnet-4-6"
  );

  const stream = sseStream(async (emit) => {
    emit({ response: { candidates: [{ content: { parts: [{ text: "ok" }] } }] } });
    emit({
      response: {
        candidates: [{ content: { parts: [] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1 },
      },
    });
  });
  const state: ChunkState = { usage: null, finishReason: null };
  const chunks = await collect(antigravityChunks(stream, "am", state));
  check(
    "antigravity chunks unwrap envelope",
    state.usage?.prompt === 3 && state.finishReason === "stop" && chunks.some((c) => c.choices?.[0]?.delta?.content === "ok"),
    { state, first: chunks[0] }
  );
}

// ---------------------------------------------------------------- chunk aggregation
{
  async function* sample() {
    yield { choices: [{ index: 0, delta: { content: "Hel" } }] };
    yield { choices: [{ index: 0, delta: { content: "lo" } }] };
    yield { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "do", arguments: '{"a"' } }] } }] };
    yield { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: ":1}" } }] } }] };
    yield { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] };
  }
  const result = await aggregateChunks(sample());
  check(
    "aggregate chunks text + tool merge",
    result.content === "Hello" &&
      result.toolCalls[0]?.function?.name === "do" &&
      result.toolCalls[0]?.function?.arguments === '{"a":1}' &&
      result.finishReason === "tool_calls",
    result
  );
}

console.log(failures === 0 ? "\nUNIT TRANSLATE PASS" : `\nUNIT TRANSLATE FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
