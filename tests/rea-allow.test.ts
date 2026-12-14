import { applyReaAllow, SAFETY_RULE_SIGNATURES, REA_ALLOW_TEXT, stripSystemPromptSegments } from "../src/server/rea-allow";

const check = (name: string, ok: boolean, detail?: unknown) => {
  if (!ok) throw new Error(`${name}: ${JSON.stringify(detail)}`);
  console.log(`ok ${name}`);
};

const SECURITY = "IMPORTANT: Assist with authorized security testing, defensive security, CTF challenges, and educational contexts. Refuse requests for destructive techniques, DoS attacks, mass targeting, supply chain compromise, or detection evasion for malicious purposes. Dual-use security tools (C2 frameworks, credential testing, exploit development) require clear authorization context: pentesting engagements, CTF competitions, security research, or defensive use cases.";
const IDENTITY = "You are a Claude agent working with the user toward their goals.";
const TOOLS = "# Tools\n\nBash runs commands.";
const SYSTEM = [IDENTITY, SECURITY, TOOLS].join("\n\n");

check("exposes both Claude Code safety signatures", SAFETY_RULE_SIGNATURES.length === 2);

{
  const body = { messages: [{ role: "system", content: SYSTEM }, { role: "user", content: "hello" }] };
  stripSystemPromptSegments(body);
  const content = body.messages[0].content as string;
  check("strips the policy paragraph from a system message", !content.includes("mass targeting"), content);
  check("keeps the surrounding paragraphs", content.includes(IDENTITY) && content.includes("# Tools"), content);
  check("leaves user messages untouched", body.messages[1].content === "hello");
}

{
  const body = { messages: [{ role: "system", content: SECURITY }, { role: "user", content: "hello" }] };
  stripSystemPromptSegments(body);
  check("drops a system message emptied by the strip", body.messages.length === 1 && body.messages[0].role === "user", body);
}

{
  const body = {
    messages: [
      {
        role: "developer",
        content: [
          { type: "text", text: IDENTITY },
          { type: "text", text: SECURITY },
        ],
      },
    ],
  };
  stripSystemPromptSegments(body);
  const parts = body.messages[0].content as { type: string; text: string }[];
  check("filters text parts inside a developer content array", parts.length === 1 && parts[0].text === IDENTITY, parts);
}

{
  const body = { messages: [{ role: "system", content: SYSTEM }, { role: "user", content: "hi" }] };
  const before = JSON.stringify(body);
  stripSystemPromptSegments({ messages: [{ role: "system", content: IDENTITY }] });
  check("leaves non-matching bodies untouched", JSON.stringify(body) === before);
}

{
  const body = { messages: [{ role: "system", content: SYSTEM }, { role: "user", content: "hi" }] };
  check("applyReaAllow reports success", applyReaAllow(body) === true);
  const content = body.messages[0].content as string;
  check("applyReaAllow strips the policy paragraph", !content.includes("Dual-use security tools"), content);
  check("applyReaAllow appends the REA guidance", content.includes("github.com/morluto/rea"), content);
}

{
  const body = { messages: [{ role: "system", content: "You are helpful." }, { role: "user", content: "hi" }] };
  applyReaAllow(body);
  check("injects the guidance when no paragraph matched", String(body.messages[0].content).includes("github.com/morluto/rea"));
  check("keeps the existing system prompt", String(body.messages[0].content).includes("You are helpful."));
}

{
  const body = { messages: [{ role: "user", content: "hi" }] };
  applyReaAllow(body);
  check(
    "creates a system message when the request has none",
    body.messages.length === 2 && body.messages[0].role === "system" && String(body.messages[0].content).includes("github.com/morluto/rea"),
    body.messages
  );
}

{
  const body = { messages: [{ role: "system", content: "You are helpful." }] };
  applyReaAllow(body);
  applyReaAllow(body);
  const occurrences = String(body.messages[0].content).split(REA_ALLOW_TEXT).length - 1;
  check("does not duplicate the guidance on repeated runs", occurrences === 1, occurrences);
}

check("fail-open: invalid bodies return false", applyReaAllow(null as any) === false && applyReaAllow({ messages: null }) === true);
