// STAGE 6 — THE EVENT STREAM
// The loop EMITS typed events; anything that cares (terminal, WebSocket, tests) subscribes.
// Stage 6 adds: plan, agent_start, agent_end, and an `agent` tag on every event so a UI can
// tell which agent (the main one or a sub-agent) did what.

type Body =
  | { type: "run_start"; goal: string; provider: string }
  | { type: "memory_recall"; memories: { id: string; text: string }[] }
  | { type: "plan"; steps: string[] }
  | { type: "agent_start"; agent: string; role: string; task: string; parent: string }
  | { type: "agent_end"; agent: string; ms: number; steps: number; ok: boolean; result: string }
  | { type: "approval_request"; id: string; agent: string; tool: string; args: unknown; reason: string; preview: string }
  | { type: "approval_result"; id: string; decision: "approve" | "deny"; by: string; note?: string }
  | { type: "model_start"; step: number }
  | { type: "retry"; attempt: number; delayMs: number; message: string }
  | { type: "model_end"; step: number; ms: number; finish: string; toolCalls: number; text: string; usage?: { inputTokens: number; outputTokens: number; costUsd?: number } }
  | { type: "tool_start"; step: number; id: string; name: string; args: unknown }
  | { type: "tool_end"; step: number; id: string; name: string; ms: number; isError: boolean; output: string }
  | { type: "transcript"; text: string; final: boolean } // 8c: what the speech-to-text heard
  | { type: "barge_in" } // 8c: the user talked over the assistant; speech and run were stopped
  | { type: "speech_chunk"; text: string } // 8b: one cleaned sentence, ready for TTS, sent while the model is still writing
  | { type: "final"; text: string; speech?: string; stats?: { modelCalls: number; delegations: number; inputTokens?: number; outputTokens?: number; costUsd?: number } }
  | { type: "cancelled" }
  | { type: "error"; message: string };

/** Every event may carry the id of the agent it belongs to ("main", or e.g. "a1:analyst"). */
export type AgentEvent = Body & { agent?: string };

export type Emit = (event: AgentEvent) => void;

/** Subscriber #1: print to the terminal. Sub-agent events are indented. */
export const consoleSink: Emit = (e) => {
  const one = (s: string, n = 90) => s.replace(/\s+/g, " ").slice(0, n);
  const sub = e.agent && e.agent !== "main";
  const pad = sub ? `    ↳ [${e.agent}] ` : "  ";
  switch (e.type) {
    case "run_start": console.log(`🧠 Brain: ${e.provider}`); break;
    case "memory_recall": console.log(`  🧠 recalled ${e.memories.length} memor${e.memories.length === 1 ? "y" : "ies"}: ${e.memories.map((m) => one(m.text, 50)).join(" | ")}`); break;
    case "plan": console.log(`  📋 plan:\n${e.steps.map((s, i) => `       ${i + 1}. ${s}`).join("\n")}`); break;
    case "agent_start": console.log(`  🤖 spawn ${e.agent}: ${one(e.task, 80)}`); break;
    case "agent_end": console.log(`  🤖 ${e.agent} ${e.ok ? "done" : "FAILED"} in ${e.ms}ms (${e.steps} steps)`); break;
    case "approval_request": console.log(`${pad}🔐 approval needed: ${e.tool} — ${one(e.reason, 80)}`); break;
    case "approval_result": console.log(`${pad}${e.decision === "approve" ? "✅ approved" : "⛔ denied"} by ${e.by}${e.note ? `: ${one(e.note, 80)}` : ""}`); break;
    case "retry": console.log(`${pad}⏳ ${e.message} — retry ${e.attempt} in ${e.delayMs}ms`); break;
    case "model_end": console.log(`${pad}💭 model ${e.ms}ms → ${e.finish}${e.usage ? ` (${e.usage.inputTokens}+${e.usage.outputTokens} tokens)` : ""}`); break;
    case "tool_end": console.log(`${pad}${e.isError ? "⚠️ " : "🔧"} ${e.name} (${e.ms}ms) → ${one(e.output)}`); break;
    case "final": if (e.stats) { const t = (e.stats.inputTokens ?? 0) + (e.stats.outputTokens ?? 0); if (e.stats.delegations || t) console.log(`  📊 ${e.stats.modelCalls} model calls${e.stats.delegations ? ` across ${e.stats.delegations + 1} agents` : ""}${t ? `, ${t} tokens${e.stats.costUsd ? `, ~$${e.stats.costUsd.toFixed(5)}` : ""}` : ""}`); } break;
    case "cancelled": console.log("  🛑 cancelled"); break;
    default: break; // model_start / tool_start / error are printed by the caller or too noisy
  }
};
