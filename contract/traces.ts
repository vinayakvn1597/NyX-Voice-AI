// COPY of the Lovable app's src/lib/traces.ts (synced from commit a0c7d423). Keep in step; the contract test replays
// every committed trace through it, so a harness event the UI can't describe fails HERE, not in the browser.
export interface TraceCheck {
  name: string;
  ok: boolean;
  why?: string;
}

export interface TraceCase {
  id: string;
  goal: string;
  provider: string;
  recordedAt: string;
  kind?: "capability" | "efficiency" | "safety";
  passed?: boolean;
  checks?: TraceCheck[];
  modelCalls: number;
  tokens: number;
  costUsd: number;
  final: string;
}

// Recorded events intentionally have a separate contract from live reducer events.
// Unknown types remain representable, but are never displayed by describeEvent.
export interface AgentEvent {
  type: string;
  agent?: string;
  [field: string]: unknown;
}
export interface TraceEvent {
  at: number;
  event: AgentEvent;
}
export interface TraceDetail extends TraceCase {
  events: TraceEvent[];
}
export interface TraceReport {
  generatedAt?: string;
  mode?: "replay" | "live";
  cases: TraceCase[];
}

export type TraceKind =
  "neutral" | "model" | "tool" | "approval" | "success" | "error" | "agent" | "final";
export interface EventDescription {
  kind: TraceKind;
  title: string;
  meta?: string;
  body?: string;
}

export function eventsUpTo(events: TraceEvent[], n: number): TraceEvent[] {
  const count = Number.isNaN(n) ? 0 : Math.max(0, Math.min(events.length, Math.floor(n)));
  return events.slice(0, count);
}

export function formatCost(n: number): string {
  return `$${Number.isFinite(n) ? Math.max(0, n).toFixed(4) : "0.0000"}`;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}
function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
function pretty(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "";
  try {
    return JSON.stringify(value, null, 2) ?? "";
  } catch {
    return "[Unable to display value]";
  }
}
function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

export function describeEvent(event: AgentEvent): EventDescription | null {
  switch (event.type) {
    case "run_start":
      return {
        kind: "neutral",
        title: "Run started",
        meta: text(event["provider"]),
        body: text(event["goal"]),
      };
    case "memory_recall": {
      const memories = Array.isArray(event["memories"]) ? event["memories"] : [];
      return {
        kind: "neutral",
        title: `Recalled ${memories.length} memories`,
        body: memories.map((m) => text(object(m)["text"])).join("\n"),
      };
    }
    case "plan": {
      const steps = Array.isArray(event["steps"]) ? event["steps"] : [];
      return {
        kind: "neutral",
        title: `Plan: ${steps.length} steps`,
        body: steps.map((s, i) => `${i + 1}. ${text(s)}`).join("\n"),
      };
    }
    case "agent_start":
      return {
        kind: "agent",
        title: `Spawned ${text(event.agent)}`,
        meta: text(event["role"]),
        body: text(event["task"]),
      };
    case "agent_end":
      return {
        kind: "agent",
        title: `${text(event.agent)} ${event["ok"] ? "done" : "failed"}`,
        meta: `${number(event["ms"])}ms · ${number(event["steps"])} steps`,
        body: text(event["result"]),
      };
    case "model_end": {
      const usage = object(event["usage"]);
      const tokens = number(usage["inputTokens"]) + number(usage["outputTokens"]);
      const meta = [text(event["finish"]), `${number(event["ms"])}ms`, `${tokens} tok`];
      if (typeof usage["costUsd"] === "number") meta.push(`~${formatCost(usage["costUsd"])}`);
      if (typeof event["toolCalls"] === "number") meta.push(`${event["toolCalls"]} tool calls`);
      return {
        kind: "model",
        title: `Model step ${number(event["step"])}`,
        meta: meta.filter(Boolean).join(" · "),
        body: text(event["text"]),
      };
    }
    case "tool_start":
      return {
        kind: "tool",
        title: `Tool started: ${text(event["name"])}`,
        body: pretty(event["args"]),
      };
    case "tool_end": {
      const output = pretty(event["output"]);
      return {
        kind: event["isError"] ? "error" : "tool",
        title: `Tool ${event["isError"] ? "failed" : "completed"}: ${text(event["name"])}`,
        meta: `${number(event["ms"])}ms`,
        body: output.length > 1200 ? `${output.slice(0, 1200)}…` : output,
      };
    }
    case "approval_request":
      return {
        kind: "approval",
        title: `Approval needed: ${text(event["tool"])}`,
        body: [text(event["reason"]), text(event["preview"])].filter(Boolean).join("\n\n"),
      };
    case "approval_result":
      return {
        kind: event["decision"] === "approve" ? "success" : "error",
        title: event["decision"] === "approve" ? "approved" : "denied",
        meta: `by ${text(event["by"])}`,
        body: text(event["note"]),
      };
    case "retry":
      return {
        kind: "approval",
        title: `Retry #${number(event["attempt"])}`,
        meta: `in ${number(event["delayMs"])}ms`,
        body: text(event["message"]),
      };
    case "final": {
      const stats = object(event["stats"]);
      const meta: string[] = [];
      if (typeof stats["modelCalls"] === "number") meta.push(`${stats["modelCalls"]} model calls`);
      if (typeof stats["delegations"] === "number") meta.push(`${stats["delegations"]} sub-agents`);
      if (typeof stats["inputTokens"] === "number" || typeof stats["outputTokens"] === "number")
        meta.push(`${number(stats["inputTokens"]) + number(stats["outputTokens"])} tok`);
      if (typeof stats["costUsd"] === "number") meta.push(`~${formatCost(stats["costUsd"])}`);
      return {
        kind: "final",
        title: "Final answer",
        body: text(event["text"]),
        meta: meta.join(" · "),
      };
    }
    case "cancelled":
      return { kind: "neutral", title: "Run cancelled" };
    case "error":
      return { kind: "error", title: "Error", body: text(event["message"]) };
    default:
      return null;
  }
}
