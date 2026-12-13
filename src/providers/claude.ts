import Anthropic from "@anthropic-ai/sdk";
import type { Provider, Msg, Turn } from "../provider.js";

function toAnthropic(messages: Msg[]): Anthropic.MessageParam[] {
  return messages.map((m): Anthropic.MessageParam => {
    if (m.role === "user") return { role: "user", content: m.text };
    if (m.role === "assistant") return { role: "assistant", content: m.raw as Anthropic.ContentBlock[] };
    return {
      role: "user", // ALL tool results for one turn go in ONE user message
      content: m.results.map((r) => ({
        type: "tool_result" as const,
        tool_use_id: r.id,
        content: r.output,
        is_error: r.isError,
      })),
    };
  });
}

export function claudeProvider(): Provider {
  const client = new Anthropic(); // ANTHROPIC_API_KEY or `ant auth login`
  const model = process.env.CLAUDE_MODEL ?? "claude-opus-5-5";
  return {
    name: `claude/${model}`,
    async generate({ system, messages, tools, signal, onText }): Promise<Turn> {
      const params = {
        model,
        max_tokens: 16000,
        system,
        output_config: { effort: "medium" as const },
        tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters as Anthropic.Tool.InputSchema })),
        messages: toAnthropic(messages),
      };
      let res: Anthropic.Message;
      if (onText) {
        let streamedAny = false;
        try {
          const stream = client.messages.stream(params, { signal });
          stream.on("text", (d) => { streamedAny = true; onText(d); });
          res = await stream.finalMessage();
        } catch (e: any) {
          if (streamedAny) e.streamed = true; // text already spoken: do not retry
          throw e;
        }
      } else res = await client.messages.create(params, { signal });
      const toolCalls = res.content
        .filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use")
        .map((b) => ({ id: b.id, name: b.name, args: b.input as Record<string, unknown> }));
      const text = res.content.filter((b): b is Anthropic.TextBlock => b.type === "text").map((b) => b.text).join("\n");
      const finish: Turn["finish"] =
        res.stop_reason === "refusal" ? "refused" : res.stop_reason === "max_tokens" ? "truncated" : toolCalls.length ? "tool_use" : "done";
      const u = res.usage;
      const usage = u ? { inputTokens: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), outputTokens: u.output_tokens ?? 0 } : undefined;
      return { text, toolCalls, raw: res.content, finish, ...(usage && { usage }) };
    },
  };
}
