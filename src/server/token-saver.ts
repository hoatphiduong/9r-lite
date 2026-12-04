// Token savers applied on the hub (OpenAI chat) request.
// All of them fail open: a saver error never blocks the request.
// Client bypass: header X-9r-Token-Saver: off

import { getSettings } from "./auth";

type Any = Record<string, any>;

const RTK_TOOL_LIMIT = 2400;
const RTK_HEAD = 1200;
const RTK_TAIL = 600;

function compressToolResult(text: string): string {
  if (text.length <= RTK_TOOL_LIMIT) return text;
  return `${text.slice(0, RTK_HEAD)}\n\n[… ${text.length - RTK_HEAD - RTK_TAIL} characters elided by the token saver …]\n\n${text.slice(-RTK_TAIL)}`;
}

const CAVEMAN_PROMPT =
  "Be maximally terse. No greetings, no restating the question, no hedging. Short sentences. Code stays exact.";
const PONYTAIL_PROMPTS: Record<string, string> = {
  lite: "Keep prose lean and skip filler; keep explanations complete enough to act on.",
  full: "Answer in compact form: conclusions first, minimal prose, no repetition of the request.",
  ultra: "Answer with the smallest correct output: code or result only unless asked to explain.",
};

function appendSystem(body: Any, text: string) {
  const messages: Any[] = Array.isArray(body.messages) ? body.messages : [];
  const first = messages[0];
  if (first && (first.role === "system" || first.role === "developer")) {
    first.content = typeof first.content === "string" ? `${first.content}\n\n${text}` : first.content;
  } else {
    messages.unshift({ role: "system", content: text });
  }
  body.messages = messages;
}

type Settings = {
  rtk_enabled: number;
  caveman_enabled: number;
  ponytail_mode: string;
  custom_system_prompt: string | null;
  headroom_enabled: number;
  headroom_url: string | null;
};

export async function applyTokenSavers(body: Any, bypass: boolean): Promise<Any> {
  if (bypass) return body;
  let settings: Settings;
  try {
    settings = getSettings() as unknown as Settings;
  } catch {
    return body;
  }

  try {
    if (settings.rtk_enabled) {
      for (const msg of body.messages ?? []) {
        if (msg.role === "tool" && typeof msg.content === "string") {
          msg.content = compressToolResult(msg.content);
        }
        if (Array.isArray(msg.content)) {
          for (const part of msg.content) {
            if (part?.type === "tool_result" && typeof part.content === "string") {
              part.content = compressToolResult(part.content);
            }
          }
        }
      }
    }
  } catch {
    /* fail open */
  }

  try {
    if (settings.caveman_enabled) appendSystem(body, CAVEMAN_PROMPT);
    const pony = PONYTAIL_PROMPTS[settings.ponytail_mode];
    if (pony) appendSystem(body, pony);
    if (settings.custom_system_prompt?.trim()) appendSystem(body, settings.custom_system_prompt.trim());
  } catch {
    /* fail open */
  }

  try {
    if (settings.headroom_enabled && settings.headroom_url) {
      const res = await fetch(`${settings.headroom_url.replace(/\/+$/, "")}/compress`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: body.messages }),
        signal: AbortSignal.timeout(4000),
      });
      if (res.ok) {
        const json = (await res.json()) as { messages?: unknown };
        if (Array.isArray(json.messages)) body.messages = json.messages;
      }
    }
  } catch {
    /* headroom down → fail open */
  }

  return body;
}
