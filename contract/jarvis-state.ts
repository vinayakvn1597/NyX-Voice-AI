// EXCERPT of the Lovable app's src/lib/jarvis-state.ts (project 6a44d33b-…, commit baa29902:
// memory_recall + multi-agent + approval + voice `speech`/`speech_chunk` + live-voice events). Kept here ONLY so tests can replay real harness events
// through the UI's own reducer. If you change the UI's state logic in Lovable, re-copy this file.
// (UI-only helpers such as summarizeEvent / formatOffset are omitted.)

export type NodeId = "web" | "files" | "memory" | "calculator" | "clock" | "agents";

export type NodeFlashStatus = "success" | "error";

export interface NodeFlash {
  status: NodeFlashStatus;
  nonce: number;
}

interface BaseEvent {
  seq: number;
  ts: number;
  agent?: string;
}

export interface RecalledMemory {
  id: string;
  text: string;
}

export type ApprovalDecision = "approve" | "deny";

export interface ApprovalRequest extends BaseEvent {
  type: "approval_request";
  id: string;
  agent: string;
  tool: string;
  args: unknown;
  reason: string;
  preview: string;
}

export interface FinalStats {
  modelCalls: number;
  delegations: number;
}

export interface SubAgentInfo {
  id: string;
  status: "running" | "ok" | "failed";
}

export type JarvisEvent =
  | ApprovalRequest
  | (BaseEvent & {
      type: "approval_result";
      id: string;
      decision: ApprovalDecision;
      by: "user" | "timeout" | "cancelled" | "policy";
      note?: string;
    })
  | (BaseEvent & { type: "run_start"; goal: string; provider: string })
  | (BaseEvent & { type: "memory_recall"; memories: RecalledMemory[] })
  | (BaseEvent & { type: "plan"; steps: string[] })
  | (BaseEvent & {
      type: "agent_start";
      agent: string;
      role: string;
      task: string;
      parent: string;
    })
  | (BaseEvent & {
      type: "agent_end";
      agent: string;
      ms: number;
      steps: number;
      ok: boolean;
      result: string;
    })
  | (BaseEvent & { type: "model_start"; step: number })
  | (BaseEvent & {
      type: "model_end";
      step: number;
      ms: number;
      finish?: string;
      toolCalls?: number;
      text?: string;
    })
  | (BaseEvent & { type: "retry"; attempt: number; delayMs: number; message: string })
  | (BaseEvent & { type: "tool_start"; step: number; id: string; name: string; args?: unknown })
  | (BaseEvent & {
      type: "tool_end";
      step: number;
      id: string;
      name: string;
      ms: number;
      isError?: boolean;
      output?: unknown;
    })
  | (BaseEvent & { type: "speech_chunk"; text: string })
  | (BaseEvent & { type: "voice_ready"; sampleRate: number; encoding: "pcm16" })
  | (BaseEvent & { type: "voice_stopped"; reason?: string })
  | (BaseEvent & { type: "transcript"; text: string; final: boolean })
  | (BaseEvent & { type: "barge_in" })
  | (BaseEvent & { type: "audio_stop" })
  | (BaseEvent & { type: "final"; text: string; speech?: string; stats?: FinalStats })
  | (BaseEvent & { type: "cancelled" })
  | (BaseEvent & { type: "error"; message: string });

export interface JarvisState {
  isRunning: boolean;
  pendingApprovals: ApprovalRequest[];
  thinkingAgents: Record<string, true>;
  runningAgents: Record<string, true>;
  subAgents: SubAgentInfo[];
  plan: string[] | null;
  provider: string | null;
  goal: string | null;
  runStartTs: number | null;
  activeTools: Record<string, NodeId>;
  nodeCounts: Record<NodeId, number>;
  nodeFlashes: Partial<Record<NodeId, NodeFlash>>;
  finalText: string | null;
  finalSpeech: string | null;
  finalStats: FinalStats | null;
  events: JarvisEvent[];
}

export const INITIAL_NODE_COUNTS: Record<NodeId, number> = {
  web: 0,
  files: 0,
  memory: 0,
  calculator: 0,
  clock: 0,
  agents: 0,
};

export const initialJarvisState: JarvisState = {
  isRunning: false,
  pendingApprovals: [],
  thinkingAgents: {},
  runningAgents: {},
  subAgents: [],
  plan: null,
  provider: null,
  goal: null,
  runStartTs: null,
  activeTools: {},
  nodeCounts: { ...INITIAL_NODE_COUNTS },
  nodeFlashes: {},
  finalText: null,
  finalSpeech: null,
  finalStats: null,
  events: [],
};

export function mapToolToNode(toolName: string): NodeId {
  switch (toolName) {
    case "calculate":
      return "calculator";
    case "read_file":
    case "write_file":
      return "files";
    case "get_time":
      return "clock";
    case "remember":
    case "recall":
    case "forget":
      return "memory";
    case "make_plan":
    case "delegate_task":
      return "agents";
    default:
      return "web";
  }
}

export function isOrbThinking(state: JarvisState): boolean {
  return (
    state.pendingApprovals.length === 0 &&
    (Object.keys(state.thinkingAgents).length > 0 || Object.keys(state.activeTools).length > 0)
  );
}

export function getActiveNodes(state: JarvisState): Set<NodeId> {
  const active = new Set<NodeId>(Object.values(state.activeTools));
  if (Object.keys(state.runningAgents).length > 0) {
    active.add("agents");
  }
  return active;
}

export type JarvisAction =
  | { type: "event"; event: JarvisEvent }
  | { type: "clear_flash"; node: NodeId; nonce: number }
  | { type: "reset" };

export function jarvisReducer(state: JarvisState, action: JarvisAction): JarvisState {
  if (action.type === "reset") {
    return {
      ...initialJarvisState,
      nodeCounts: { ...INITIAL_NODE_COUNTS },
    };
  }

  if (action.type === "clear_flash") {
    const existing = state.nodeFlashes[action.node];
    if (!existing || existing.nonce !== action.nonce) return state;
    const nextFlashes = { ...state.nodeFlashes };
    delete nextFlashes[action.node];
    return { ...state, nodeFlashes: nextFlashes };
  }

  const ev = action.event;
  switch (ev.type) {
    case "approval_request":
      return { ...state, isRunning: true, pendingApprovals: [...state.pendingApprovals, ev], events: [...state.events, ev] };
    case "approval_result":
      return { ...state, pendingApprovals: state.pendingApprovals.filter((r) => r.id !== ev.id), events: [...state.events, ev] };
    case "run_start":
      return {
        isRunning: true,
        pendingApprovals: [],
        thinkingAgents: {},
        runningAgents: {},
        subAgents: [],
        plan: null,
        provider: ev.provider,
        goal: ev.goal,
        runStartTs: ev.ts,
        activeTools: {},
        nodeCounts: { ...INITIAL_NODE_COUNTS },
        nodeFlashes: {},
        finalText: null,
  finalSpeech: null,
        finalStats: null,
        events: [ev],
      };
    case "plan":
      return {
        ...state,
        isRunning: true,
        plan: Array.isArray(ev.steps) ? ev.steps : [],
        events: [...state.events, ev],
      };
    case "agent_start": {
      const exists = state.subAgents.some((a) => a.id === ev.agent);
      const nextSubAgents: SubAgentInfo[] = exists
        ? state.subAgents.map((a) => (a.id === ev.agent ? { ...a, status: "running" } : a))
        : [...state.subAgents, { id: ev.agent, status: "running" }];
      return {
        ...state,
        isRunning: true,
        runningAgents: { ...state.runningAgents, [ev.agent]: true },
        subAgents: nextSubAgents,
        events: [...state.events, ev],
      };
    }
    case "agent_end": {
      const nextRunningAgents = { ...state.runningAgents };
      delete nextRunningAgents[ev.agent];
      const nextStatus = ev.ok ? "ok" : "failed";
      const exists = state.subAgents.some((a) => a.id === ev.agent);
      const nextSubAgents: SubAgentInfo[] = exists
        ? state.subAgents.map((a) => (a.id === ev.agent ? { ...a, status: nextStatus } : a))
        : [...state.subAgents, { id: ev.agent, status: nextStatus }];
      const prevFlash = state.nodeFlashes.agents;
      const nextNonce = (prevFlash?.nonce ?? 0) + 1;
      return {
        ...state,
        runningAgents: nextRunningAgents,
        subAgents: nextSubAgents,
        nodeCounts: {
          ...state.nodeCounts,
          agents: state.nodeCounts.agents + 1,
        },
        nodeFlashes: {
          ...state.nodeFlashes,
          agents: {
            status: ev.ok ? "success" : "error",
            nonce: nextNonce,
          },
        },
        events: [...state.events, ev],
      };
    }
    case "model_start": {
      const agentKey = ev.agent ?? "main";
      return {
        ...state,
        isRunning: true,
        thinkingAgents: { ...state.thinkingAgents, [agentKey]: true },
        events: [...state.events, ev],
      };
    }
    case "model_end": {
      const agentKey = ev.agent ?? "main";
      const nextThinking = { ...state.thinkingAgents };
      delete nextThinking[agentKey];
      return {
        ...state,
        thinkingAgents: nextThinking,
        events: [...state.events, ev],
      };
    }
    case "retry":
      return {
        ...state,
        events: [...state.events, ev],
      };
    case "tool_start": {
      const node = mapToolToNode(ev.name);
      return {
        ...state,
        isRunning: true,
        activeTools: { ...state.activeTools, [ev.id]: node },
        events: [...state.events, ev],
      };
    }
    case "tool_end": {
      const mappedNode = state.activeTools[ev.id] ?? mapToolToNode(ev.name);
      const nextActiveTools = { ...state.activeTools };
      delete nextActiveTools[ev.id];
      const prevFlash = state.nodeFlashes[mappedNode];
      const nextNonce = (prevFlash?.nonce ?? 0) + 1;
      return {
        ...state,
        activeTools: nextActiveTools,
        nodeCounts: {
          ...state.nodeCounts,
          [mappedNode]: state.nodeCounts[mappedNode] + 1,
        },
        nodeFlashes: {
          ...state.nodeFlashes,
          [mappedNode]: {
            status: ev.isError ? "error" : "success",
            nonce: nextNonce,
          },
        },
        events: [...state.events, ev],
      };
    }
    case "memory_recall": {
      const memories = Array.isArray(ev.memories) ? ev.memories : [];
      const prevFlash = state.nodeFlashes.memory;
      const nextNonce = (prevFlash?.nonce ?? 0) + 1;
      return {
        ...state,
        nodeCounts: {
          ...state.nodeCounts,
          memory: state.nodeCounts.memory + memories.length,
        },
        nodeFlashes: {
          ...state.nodeFlashes,
          memory: { status: "success", nonce: nextNonce },
        },
        events: [...state.events, ev],
      };
    }
    case "speech_chunk":
    case "voice_ready":
    case "voice_stopped":
    case "transcript":
    case "barge_in":
    case "audio_stop":
      return { ...state, events: [...state.events, ev] };
    case "final":
      return {
        ...state,
        isRunning: false,
        pendingApprovals: [],
        thinkingAgents: {},
        runningAgents: {},
        activeTools: {},
        finalText: ev.text,
        finalSpeech: ev.speech ?? null,
        finalStats: ev.stats ?? null,
        events: [...state.events, ev],
      };
    case "cancelled":
      return {
        ...state,
        isRunning: false,
        pendingApprovals: [],
        thinkingAgents: {},
        runningAgents: {},
        activeTools: {},
        events: [...state.events, ev],
      };
    case "error":
      return {
        ...state,
        isRunning: false,
        pendingApprovals: [],
        thinkingAgents: {},
        runningAgents: {},
        activeTools: {},
        events: [...state.events, ev],
      };
  }
}

const KNOWN_TYPES = new Set([
  "approval_request",
  "approval_result",
  "run_start",
  "memory_recall",
  "plan",
  "agent_start",
  "agent_end",
  "model_start",
  "model_end",
  "retry",
  "tool_start",
  "tool_end",
  "speech_chunk",
  "voice_ready",
  "voice_stopped",
  "transcript",
  "barge_in",
  "audio_stop",
  "final",
  "cancelled",
  "error",
]);

export function parseJarvisEvent(raw: string): JarvisEvent | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record["type"] !== "string" || !KNOWN_TYPES.has(record["type"])) {
      return null;
    }
    if (
      record["type"] === "approval_request" &&
      (typeof record["id"] !== "string" || typeof record["agent"] !== "string" || typeof record["tool"] !== "string" ||
        typeof record["reason"] !== "string" || typeof record["preview"] !== "string")
    )
      return null;
    if (
      record["type"] === "approval_result" &&
      (typeof record["id"] !== "string" || (record["decision"] !== "approve" && record["decision"] !== "deny") ||
        !["user", "timeout", "cancelled", "policy"].includes(String(record["by"])) ||
        (record["note"] !== undefined && typeof record["note"] !== "string"))
    )
      return null;
    if (record["type"] === "speech_chunk" && typeof record["text"] !== "string") return null;
    if (
      record["type"] === "voice_ready" &&
      (typeof record["sampleRate"] !== "number" || !Number.isFinite(record["sampleRate"]) || record["sampleRate"] <= 0 || record["encoding"] !== "pcm16")
    )
      return null;
    if (record["type"] === "voice_stopped" && record["reason"] !== undefined && typeof record["reason"] !== "string") return null;
    if (record["type"] === "transcript" && (typeof record["text"] !== "string" || typeof record["final"] !== "boolean")) return null;
    const seq = typeof record["seq"] === "number" ? record["seq"] : 0;
    const ts = typeof record["ts"] === "number" ? record["ts"] : Date.now();
    return { ...record, seq, ts } as JarvisEvent;
  } catch {
    return null;
  }
}
