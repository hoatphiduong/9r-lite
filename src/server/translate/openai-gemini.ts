// OpenAI chat completions ⇄ Gemini generateContent.

type Any = Record<string, any>;

const textOf = (blocks: Any[]): string =>
  blocks
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("");

function dataUrlToInline(url: string) {
  const m = /^data:([^;]+);base64,(.*)$/.exec(url);
  return m ? { inlineData: { mimeType: m[1], data: m[2] } } : null;
}

export function openAIToGeminiRequest(body: Any, upstreamModel: string): Any {
  const messages: Any[] = Array.isArray(body.messages) ? body.messages : [];
  const systemParts: string[] = [];
  const contents: Any[] = [];
  const toolNames = new Map<string, string>();

  for (const msg of messages) {
    if (msg.role === "system" || msg.role === "developer") {
      systemParts.push(typeof msg.content === "string" ? msg.content : textOf(msg.content ?? []));
      continue;
    }
    if (msg.role === "tool") {
      const name = toolNames.get(msg.tool_call_id) ?? "tool";
      const responseText = typeof msg.content === "string" ? msg.content : textOf(msg.content ?? []);
      contents.push({
        role: "user",
        parts: [{ functionResponse: { name, response: { content: responseText } } }],
      });
      continue;
    }
    const parts: Any[] = [];
    if (typeof msg.content === "string") {
      if (msg.content) parts.push({ text: msg.content });
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part?.type === "text") parts.push({ text: part.text ?? "" });
        else if (part?.type === "image_url") {
          const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url ?? "";
          const inline = dataUrlToInline(url);
          parts.push(inline ?? { text: `[image: ${url}]` });
        }
      }
    }
    for (const call of msg.tool_calls ?? []) {
      const name = call?.function?.name ?? "";
      toolNames.set(call?.id ?? "", name);
      let args: Any = {};
      try {
        args = JSON.parse(call?.function?.arguments || "{}");
      } catch {
        args = {};
      }
      parts.push({ functionCall: { name, args } });
    }
    if (parts.length === 0) parts.push({ text: "" });
    contents.push({ role: msg.role === "assistant" ? "model" : "user", parts });
  }

  const req: Any = { contents };
  if (systemParts.length) req.systemInstruction = { parts: [{ text: systemParts.join("\n\n") }] };
  const generationConfig: Any = {};
  if (typeof body.temperature === "number") generationConfig.temperature = body.temperature;
  if (typeof body.top_p === "number") generationConfig.topP = body.top_p;
  const maxTokens = body.max_tokens ?? body.max_completion_tokens;
  if (typeof maxTokens === "number") generationConfig.maxOutputTokens = maxTokens;
  if (body.stop) generationConfig.stopSequences = Array.isArray(body.stop) ? body.stop : [body.stop];
  if (Object.keys(generationConfig).length) req.generationConfig = generationConfig;

  if (Array.isArray(body.tools) && body.tools.length) {
    const declarations = body.tools
      .filter((t: Any) => t?.type === "function" && t.function)
      .map((t: Any) => {
        const decl: Any = { name: t.function.name, description: t.function.description };
        if (t.function.parameters) decl.parameters = t.function.parameters;
        return decl;
      });
    if (declarations.length) req.tools = [{ functionDeclarations: declarations }];
  }
  void upstreamModel;
  return req;
}

const FINISH_TO_OPENAI: Record<string, string> = {
  STOP: "stop",
  MAX_TOKENS: "length",
  SAFETY: "content_filter",
  RECITATION: "content_filter",
  BLOCKLIST: "content_filter",
};

export function geminiResponseToOpenAI(json: Any, model: string) {
  const candidate = json.candidates?.[0];
  const parts: Any[] = candidate?.content?.parts ?? [];
  const text = parts
    .filter((p) => typeof p?.text === "string")
    .map((p) => p.text)
    .join("");
  const toolCalls = parts
    .filter((p) => p?.functionCall)
    .map((p, i) => ({
      id: `call_${i}_${crypto.randomUUID().slice(0, 8)}`,
      type: "function",
      function: { name: p.functionCall.name, arguments: JSON.stringify(p.functionCall.args ?? {}) },
    }));
  const usage = json.usageMetadata ?? {};
  const prompt = usage.promptTokenCount ?? 0;
  const completion = usage.candidatesTokenCount ?? 0;
  return {
    id: `chatcmpl-${crypto.randomUUID()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: text || null, tool_calls: toolCalls.length ? toolCalls : undefined },
        finish_reason: FINISH_TO_OPENAI[candidate?.finishReason ?? ""] ?? "stop",
      },
    ],
    usage: {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: prompt + completion,
      prompt_tokens_details: { cached_tokens: usage.cachedContentTokenCount ?? 0 },
    },
  };
}

/** Gemini request endpoint for a model: {base}/{model}:generateContent|streamGenerateContent. */
export function geminiUrl(baseUrl: string, model: string, stream: boolean, apiKey?: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  const method = stream ? "streamGenerateContent?alt=sse" : "generateContent";
  const key = apiKey ? `${stream ? "&" : "?"}key=${encodeURIComponent(apiKey)}` : "";
  return `${base}/${encodeURIComponent(model)}:${method}${key}`;
}
