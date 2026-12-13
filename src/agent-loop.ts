// STAGE 6 — THE REUSABLE AGENT LOOP
// In stages 1-5 this lived inside runAgent. A sub-agent is *the same loop* with a different
// system prompt, a smaller toolset, a fresh conversation and a smaller step budget.
// So the loop is extracted here, and both the main agent and every sub-agent call it.
//
//   while (model asks for a tool) { run it; show the model the result; }

import type { Msg, Provider } from "./provider.js";
import type { ToolRegistry, RunState } from "./registry.js";
import { withRetry } from "./retry.js";
import type { Emit } from "./events.js";
import { SentenceChunker, toSpeech } from "./voice.js";

export type LoopConfig = {
  provider: Provider;
  system: string;
  messages: Msg[]; // mutated: the conversation grows as the loop runs
  registry: ToolRegistry;
  emit: Emit; // events from this loop are tagged with `agent` before being passed on
  signal?: AbortSignal;
  maxSteps: number;
  agent: string; // "main" or e.g. "a1:analyst"
  depth: number;
  run: RunState;
  onSpeech?: (sentence: string) => void; // 8b: called with each finished sentence while the model streams
};

export type LoopResult =
  | { kind: "final"; text: string; steps: number }
  | { kind: "cancelled"; steps: number }
  | { kind: "budget"; steps: number }
  | { kind: "max_steps"; steps: number };

export async function runLoop(cfg: LoopConfig): Promise<LoopResult> {
  const { provider, system, messages, registry, signal, agent } = cfg;
  const emit: Emit = (e) => cfg.emit({ ...e, agent });

  for (let step = 1; step <= cfg.maxSteps; step++) {
    if (signal?.aborted) return { kind: "cancelled", steps: step - 1 };
    // A runaway loop costs real money. The check is BEFORE each model call, so a run can overshoot by at most one call.
    if (cfg.run.budgetTokens > 0 && cfg.run.inputTokens + cfg.run.outputTokens >= cfg.run.budgetTokens) return { kind: "budget", steps: step - 1 };

    // 1) Ask the model. Transient failures (429/5xx/network) are retried with backoff.
    emit({ type: "model_start", step });
    const t0 = Date.now();
    cfg.run.modelCalls++;
    let turn;
    try {
      turn = await withRetry(
        async () => {
          if (!cfg.onSpeech) return provider.generate({ system, messages, tools: registry.specs(), signal });
          const chunker = new SentenceChunker();
          const say = (parts: string[]) => { for (const p of parts) { const t = toSpeech(p); if (t) cfg.onSpeech!(t); } };
          const t = await provider.generate({ system, messages, tools: registry.specs(), signal, onText: (d) => say(chunker.push(d)) });
          say(chunker.flush());
          return t;
        },
        { onRetry: (e, attempt, delayMs) => emit({ type: "retry", attempt, delayMs, message: e.message }) },
      );
    } catch (e: any) {
      if (signal?.aborted) return { kind: "cancelled", steps: step }; // abort surfaces as an AbortError; not a failure
      throw e;
    }
    if (turn.usage) {
      cfg.run.inputTokens += turn.usage.inputTokens;
      cfg.run.outputTokens += turn.usage.outputTokens;
      cfg.run.costUsd += turn.usage.costUsd ?? 0;
    }
    emit({ type: "model_end", step, ms: Date.now() - t0, finish: turn.finish, toolCalls: turn.toolCalls.length, text: turn.text, ...(turn.usage && { usage: turn.usage }) });

    // 2) Keep the model's turn in history, exactly as returned.
    messages.push({ role: "assistant", text: turn.text, toolCalls: turn.toolCalls, raw: turn.raw });

    // 3) Done, or asking for tools?
    if (turn.finish === "refused") return { kind: "final", text: `(The model declined: ${turn.text})`, steps: step };
    if (turn.finish === "truncated") return { kind: "final", text: `${turn.text}\n(Cut off: output limit reached.)`, steps: step };
    if (turn.finish !== "tool_use") return { kind: "final", text: turn.text, steps: step };

    // 4) Run all requested tools IN PARALLEL. registry.execute never throws.
    //    If several of them are delegate_task calls, those sub-agents run in parallel too.
    const results = await Promise.all(
      turn.toolCalls.map(async (call) => {
        // Providers number tool calls per response ("call_0"), so two agents can reuse an id.
        // Events get a globally unique id; the real id stays on the message sent back to the model.
        const eid = `${agent}/${call.id}`;
        emit({ type: "tool_start", step, id: eid, name: call.name, args: call.args });
        const r = await registry.execute(call, { signal, emit: cfg.emit, agent, depth: cfg.depth, run: cfg.run });
        emit({ type: "tool_end", step, id: eid, name: r.name, ms: r.ms, isError: r.isError, output: r.output });
        return r;
      }),
    );

    // 5) Show the results to the model, then loop around.
    messages.push({ role: "tool", results });
  }
  return { kind: "max_steps", steps: cfg.maxSteps };
}
