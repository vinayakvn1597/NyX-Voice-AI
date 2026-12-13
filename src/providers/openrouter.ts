// Gemma 4 through OpenRouter, using plain fetch (no SDK) so the wire format is visible.
// OpenRouter speaks the "OpenAI chat completions" dialect, which most providers copy:
//
//   you   → { model, messages:[{role, content}], tools:[{type:"function", function:{...}}] }
//   reply → choices[0].message = { content, tool_calls:[{id, function:{name, arguments:"<JSON string>"}}] }
//   tool result → a message { role:"tool", tool_call_id, content }   (one message PER result)

import type { Provider, Msg, Turn, ToolCall } from "../provider.js";

const BASE = "https://openrouter.ai/api/v1";

function toOpenAI(system: string, messages: Msg[]): any[] {
  const out: any[] = [{ role: "system", content: system }];
  for (const m of messages) {
    if (m.role === "user") out.push({ role: "user", content: m.text });
    else if (m.role === "assistant") {
      const msg: any = { role: "assistant", content: m.text || null };
      if (m.toolCalls.length)
        msg.tool_calls = m.toolCalls.map((c) => ({
          id: c.id,
          type: "function",
          function: { name: c.name, arguments: JSON.stringify(c.args) },
        }));
      out.push(msg);
    } else for (const r of m.results) out.push({ role: "tool", tool_call_id: r.id, content: r.isError ? `Error: ${r.output}` : r.output });
  }
  return out;
}

/**
 * Read an OpenAI-style server-sent-events stream ("data: {json}\n\n" … "data: [DONE]") and rebuild the same
 * message a non-streaming call would have returned. Tool calls arrive in FRAGMENTS: the id and name come first,
 * then the JSON arguments in pieces, all keyed by `index`.
 */
export async function readOpenAIStream(body: ReadableStream<Uint8Array>, onText?: (d: string) => void): Promise<{ message: any; finish_reason?: string; usage?: any }> {
  const decoder = new TextDecoder();
  let buf = "", content = "", finish: string | undefined, usage: any;
  const calls: { id: string; name: string; arguments: string }[] = [];
  const handle = (line: string) => {
    if (!line.startsWith("data:")) return; // blank lines and ": OPENROUTER PROCESSING" keep-alives
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    let chunk: any;
    try { chunk = JSON.parse(payload); } catch { return; }
    if (chunk.error) {
      const err: any = new Error(`OpenRouter ${chunk.error.code ?? "stream"}: ${chunk.error.message ?? "error mid-stream"}`);
      err.status = typeof chunk.error.code === "number" ? chunk.error.code : undefined;
      throw err;
    }
    if (chunk.usage) usage = chunk.usage; // the final chunk carries token counts and has no choices
    const choice = chunk.choices?.[0];
    if (!choice) return;
    const delta = choice.delta ?? {};
    if (typeof delta.content === "string" && delta.content) { content += delta.content; onText?.(delta.content); }
    for (const tc of delta.tool_calls ?? []) {
      const c = (calls[tc.index ?? 0] ??= { id: "", name: "", arguments: "" });
      if (tc.id) c.id = tc.id;
      if (tc.function?.name) c.name += tc.function.name;
      if (tc.function?.arguments) c.arguments += tc.function.arguments;
    }
    if (choice.finish_reason) finish = choice.finish_reason;
  };
  const reader = body.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) { handle(buf.slice(0, nl).replace(/\r$/, "")); buf = buf.slice(nl + 1); }
  }
  if (buf.trim()) handle(buf.trim());
  const tool_calls = calls.filter(Boolean).map((c, i) => ({ id: c.id || `call_${i}`, type: "function", function: { name: c.name, arguments: c.arguments } }));
  return { message: { role: "assistant", content: content || null, ...(tool_calls.length && { tool_calls }) }, finish_reason: finish, usage };
}

export function openRouterProvider(): Provider {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) throw new Error("OPENROUTER_API_KEY is not set (put it in .env).");
  const model = process.env.GEMMA_MODEL ?? "google/gemma-4-26b-a4b-it";

  return {
    name: `openrouter/${model}`,
    async generate({ system, messages, tools, signal, onText }): Promise<Turn> {
      const res = await fetch(`${BASE}/chat/completions`, {
        method: "POST",
        signal, // lets the caller cancel mid-request (barge-in, Stop button)
        headers: { "content-type": "application/json", authorization: `Bearer ${key}`, "x-title": "agent-harness" },
        body: JSON.stringify({
          model,
          messages: toOpenAI(system, messages),
          max_tokens: 4096,
          usage: { include: true }, // ask OpenRouter to report tokens and cost
          ...(onText && { stream: true }),
          ...(tools.length && {
            tools: tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } })),
          }),
        }),
      });
      let streamedAny = false;
      let data: any;
      if (onText && res.ok && res.body) {
        // Streaming. Once ANY text has been delivered, a later failure must not be retried (see retry.ts).
        try {
          const { message, finish_reason, usage } = await readOpenAIStream(res.body, (d) => { streamedAny = true; onText(d); });
          data = { choices: [{ message, finish_reason }], usage };
        } catch (e: any) {
          if (streamedAny) e.streamed = true;
          throw e;
        }
      } else data = await res.json().catch(() => ({}));
      // OpenRouter can return HTTP 200 with an {error} body, so check both.
      if (!res.ok || data.error) {
        const err: any = new Error(`OpenRouter ${data?.error?.code ?? res.status}: ${data?.error?.message ?? res.statusText}`);
        err.status = typeof data?.error?.code === "number" ? data.error.code : res.status; // lets withRetry decide
        throw err;
      }

      const choice = data.choices?.[0];
      const msg = choice?.message ?? {};
      const toolCalls: ToolCall[] = (msg.tool_calls ?? []).map((c: any) => {
        let args: Record<string, unknown> = {};
        let argsError: string | undefined;
        try { args = JSON.parse(c.function?.arguments || "{}"); } catch (e: any) { argsError = e.message; } // registry reports this to the model
        return { id: c.id, name: c.function?.name, args, argsError };
      });

      const finish: Turn["finish"] = toolCalls.length
        ? "tool_use"
        : choice?.finish_reason === "length"
          ? "truncated"
          : choice?.finish_reason === "content_filter"
            ? "refused"
            : "done";
      const u = data.usage;
      const usage = u && Number.isFinite(u.prompt_tokens) ? { inputTokens: u.prompt_tokens, outputTokens: u.completion_tokens ?? 0, ...(Number.isFinite(u.cost) && { costUsd: u.cost }) } : undefined;
      return { text: msg.content ?? "", toolCalls, raw: msg, finish, ...(usage && { usage }) };
    },
  };
}

// Public endpoint (no key needed): which Gemma models exist, and do they support tools?
export async function listGemmaModels(): Promise<string[]> {
  const res = await fetch(`${BASE}/models`);
  const data: any = await res.json();
  return (data.data ?? [])
    .filter((m: any) => /gemma/i.test(m.id))
    .map((m: any) => `${m.id}  [${m.supported_parameters?.includes("tools") ? "tools ✓" : "no tools"}]`)
    .sort();
}
