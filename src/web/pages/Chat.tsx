import React, { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAutoRefresh } from "../lib/useAutoRefresh";
import { MessageSquare, Plus, Send, Square } from "lucide-react";
import { AliasItem, api, ModelCatalog } from "../lib/api";
import { Alert, Button, Card, EmptyState, Field, PageHeader } from "../components/ui";

type AvailableModels = {
  items: { connectionId: string; connectionName: string; provider: string; providerLabel: string; models: string[] }[];
};
type ChatMessage = { role: "user" | "assistant"; content: string };
type ContentPart = { type?: string; text?: string };
type ChatResponse = { choices?: { message?: { content?: string | ContentPart[] } }[] };

function messageText(content: string | ContentPart[] | undefined) {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map((part) => part?.text ?? "").join("") : "";
}

export default function Chat() {
  const [models, setModels] = useState<string[]>([]);
  const [selected, setSelected] = useState("");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const requestRef = useRef<AbortController | null>(null);
  const resettingRef = useRef(false);

  const loadModels = useCallback(async (initial = false) => {
    try {
      const [available, catalog] = await Promise.all([
        api<AvailableModels>("/api/connections/available-models"),
        api<ModelCatalog>("/api/models"),
      ]);
      // Compatible endpoint models already carry their prefix.
      const usable = new Set(
        available.items.flatMap((item) =>
          item.models.map((model) => (item.provider === "openai-compatible" ? model : `${item.provider}/${model}`))
        )
      );
      const choices = new Set<string>(usable);
      const resolvesToUsable = (model: string, visited = new Set<string>()): boolean => {
        if (visited.has(model)) return false;
        visited.add(model);
        if (usable.has(model)) return true;
        const alias = catalog.aliases.find((item: AliasItem) => item.alias === model);
        if (alias) return resolvesToUsable(alias.target, visited);
        const combo = catalog.combos.find((item) => item.name === model);
        return !!combo?.models.some((inner) => resolvesToUsable(inner, new Set(visited)));
      };
      catalog.aliases.forEach((item) => { if (resolvesToUsable(item.alias)) choices.add(item.alias); });
      catalog.combos.filter((item) => item.kind === "chat" && resolvesToUsable(item.name)).forEach((item) => choices.add(item.name));
      const sorted = [...choices].sort((a, b) => a.localeCompare(b));
      setModels(sorted);
      setSelected((current) => current && sorted.includes(current) ? current : (sorted[0] ?? ""));
      setError(null);
    } catch (e) {
      if (initial) setError(e instanceof Error ? e.message : "Could not load models.");
    } finally {
      if (initial) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadModels(true);
  }, [loadModels]);
  useAutoRefresh(() => loadModels());

  useEffect(() => { endRef.current?.scrollIntoView({ behavior: "smooth" }); }, [messages, sending]);

  const canSend = useMemo(() => !!selected && !!draft.trim() && !sending, [selected, draft, sending]);

  async function send(event: FormEvent) {
    event.preventDefault();
    const content = draft.trim();
    if (!content || !selected || sending) return;
    const next: ChatMessage[] = [...messages, { role: "user", content }];
    setMessages(next);
    setDraft("");
    setError(null);
    setSending(true);
    const controller = new AbortController();
    requestRef.current = controller;
    resettingRef.current = false;
    try {
      const result = await api<ChatResponse>("/api/playground/chat", {
        method: "POST",
        json: { model: selected, messages: next },
        signal: controller.signal,
      });
      const response = messageText(result.choices?.[0]?.message?.content);
      if (!response) throw new Error("The model returned an empty response.");
      setMessages([...next, { role: "assistant", content: response }]);
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") {
        if (!resettingRef.current) setError("Request stopped.");
      } else {
        setMessages(next);
        setError(e instanceof Error ? e.message : "Chat request failed.");
      }
    } finally {
      if (requestRef.current === controller) requestRef.current = null;
      resettingRef.current = false;
      setSending(false);
    }
  }

  return (
    <div>
      <PageHeader
        title="Chat"
        description="Try a configured model using your dashboard session. Messages stay in this page only."
        actions={<div className="flex gap-2">{sending && <Button variant="secondary" size="sm" onClick={() => requestRef.current?.abort()}><Square className="size-3.5" /> Stop</Button>}<Button variant="secondary" size="sm" onClick={() => { resettingRef.current = true; requestRef.current?.abort(); setMessages([]); setDraft(""); setError(null); }}><Plus className="size-4" /> New chat</Button></div>}
      />
      {error && <div className="mb-4"><Alert>{error}</Alert></div>}
      {loading ? (
        <Card className="p-8 text-center text-sm text-text-muted">Loading available models…</Card>
      ) : models.length === 0 ? (
        <EmptyState icon={<MessageSquare className="size-5" />} title="No usable models yet" body="Add a provider connection, test it successfully, then return here to try one of its models." />
      ) : (
        <Card className="flex min-h-[min(68vh,720px)] flex-col overflow-hidden">
          <div className="border-b border-border p-4">
            <div className="max-w-md">
              <Field label="Model" htmlFor="chat-model" hint="Only active, tested models and usable aliases or chat combos are listed.">
                <select id="chat-model" value={selected} onChange={(e) => setSelected(e.target.value)} className="h-10 w-full rounded-md border border-border-input bg-surface px-3 text-base text-text focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/25">
                  {models.map((model) => <option key={model} value={model}>{model}</option>)}
                </select>
              </Field>
            </div>
          </div>
          <div className="flex-1 space-y-4 overflow-y-auto p-4" aria-live="polite" aria-label="Chat messages">
            {messages.length === 0 ? (
              <div className="grid min-h-64 place-items-center text-center text-sm text-text-muted">
                <div><MessageSquare className="mx-auto mb-2 size-6 text-text-faint" /><p>Choose a model and send a message to begin.</p></div>
              </div>
            ) : messages.map((message, index) => (
              <div key={index} className={`flex ${message.role === "user" ? "justify-end" : "justify-start"}`}>
                <div className={`max-w-[85%] whitespace-pre-wrap rounded-xl px-4 py-3 text-sm ${message.role === "user" ? "bg-accent text-on-accent" : "bg-surface-2 text-text"}`}>
                  <p className="mb-1 text-xs font-semibold opacity-75">{message.role === "user" ? "You" : "Assistant"}</p>
                  {message.content}
                </div>
              </div>
            ))}
            {sending && <p className="text-sm text-text-muted" role="status">Thinking…</p>}
            <div ref={endRef} />
          </div>
          <form onSubmit={send} className="border-t border-border p-4">
            <label htmlFor="chat-message" className="sr-only">Message</label>
            <div className="flex items-end gap-2">
              <textarea id="chat-message" rows={2} value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(e); } }} placeholder="Send a message…" className="min-h-10 flex-1 resize-y rounded-md border border-border-input bg-surface px-3 py-2 text-base text-text placeholder:text-text-faint focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/25" />
              <Button type="submit" disabled={!canSend}><Send className="size-4" /> Send</Button>
            </div>
            <p className="mt-2 text-xs text-text-muted">Enter to send, Shift+Enter for a new line.</p>
          </form>
        </Card>
      )}
    </div>
  );
}
