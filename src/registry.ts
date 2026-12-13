// STAGE 6 — THE TOOL REGISTRY (now with a per-call context and subsets)
//
// Order of defence for each call:
//   1. does the tool exist?      2. are the arguments valid?
//   3. run it with a timeout     4. never let an exception escape
//   5. cap the output size       6. always return a ToolResult the model can read
//
// New in stage 7: tools can require HUMAN APPROVAL (see approvals.ts). The gate sits between validation and
// execution, fails closed, and runs exactly the arguments the human was shown.
//
// New in stage 6:
//   • ToolContext: a tool can emit events, see the abort signal, and (for delegation) reach the run state
//   • a timeout now ABORTS the tool's signal, so a timed-out sub-agent actually stops instead of running on
//   • subset(): build a smaller registry. A sub-agent only gets the tools its job needs (least privilege)

import crypto from "node:crypto";
import type { ToolSpec, ToolCall, ToolResult, Provider } from "./provider.js";
import type { Emit } from "./events.js";
import { failClosed, safePreview, type Approver, type Decision } from "./approvals.js";
import { audit } from "./audit.js";

/** Shared by every agent in ONE run: limits and counters that must not be per-agent. */
export type RunState = {
  provider: Provider;
  delegations: number;
  maxDelegations: number;
  modelCalls: number;
  inputTokens: number; // totals for the WHOLE run, sub-agents included
  outputTokens: number;
  costUsd: number;
  budgetTokens: number; // stop calling the model once input+output reaches this (0 = unlimited)
  acquire(): Promise<() => void>; // concurrency slot for sub-agents; call the returned fn to release
  approve?: Approver; // who answers approval requests (terminal, browser…). Missing ⇒ fail closed
  privateRead: boolean; // true once this run has seen private data (a tool marked `private`, or recalled memories)
  tainted: boolean; // true once this run has read untrusted content (any tool marked `untrusted`)
};

export type ToolContext = {
  signal?: AbortSignal;
  emit: Emit; // raw: events keep whatever `agent` tag you give them
  agent: string; // id of the agent making this call
  depth: number; // 0 = main agent, 1 = sub-agent
  run?: RunState;
};

export type Tool = ToolSpec & {
  run(args: any, ctx: ToolContext): string | Promise<string>; // throw an Error to signal failure
  timeoutMs?: number;
  /** Return a reason (string) if THIS call needs a human's approval, otherwise null. */
  approval?: (args: any, ctx: ToolContext) => string | null;
  /** Plain-text description of exactly what will happen, shown to the human. */
  preview?: (args: any) => string;
  /** Output of this tool is attacker-influenceable data (files, web pages). Reading it taints the run. */
  untrusted?: boolean;
  /** Output of this tool is the user's private data. After reading it, outbound tools (the web) need approval. */
  private?: boolean;
};

export type ExecResult = ToolResult & { ms: number };

export const MAX_OUTPUT_CHARS = 4000;
const DEFAULT_TIMEOUT_MS = 10_000;

/** At most `limit` holders at once; the rest wait their turn. */
export function makeSemaphore(limit: number): () => Promise<() => void> {
  let active = 0;
  const queue: (() => void)[] = [];
  const release = () => {
    active--;
    queue.shift()?.();
  };
  return () =>
    new Promise((resolve) => {
      const grant = () => { active++; resolve(release); };
      if (active < limit) grant();
      else queue.push(grant);
    });
}

// A tiny JSON-Schema checker: required fields, known fields, primitive types, enums, array items.
export function validateArgs(schema: any, args: unknown): string | null {
  if (typeof args !== "object" || args === null || Array.isArray(args)) return "arguments must be an object";
  const obj = args as Record<string, unknown>;
  for (const k of schema.required ?? []) if (!(k in obj)) return `missing required argument '${k}'`;
  for (const [k, v] of Object.entries(obj)) {
    const prop = schema.properties?.[k];
    if (!prop) return `unknown argument '${k}'. Allowed: ${Object.keys(schema.properties ?? {}).join(", ") || "(none)"}`;
    const actual = Array.isArray(v) ? "array" : v === null ? "null" : typeof v;
    const ok = prop.type === "integer" ? Number.isInteger(v) : !prop.type || prop.type === actual;
    if (!ok) return `argument '${k}' must be ${prop.type}, got ${actual}`;
    if (prop.enum && !prop.enum.includes(v)) return `argument '${k}' must be one of: ${prop.enum.join(", ")}`;
    if (prop.type === "array" && prop.items?.type && (v as unknown[]).some((x) => typeof x !== prop.items.type))
      return `argument '${k}' must be an array of ${prop.items.type}`;
  }
  return null;
}

export class ToolRegistry {
  private tools = new Map<string, Tool>();

  register(tool: Tool): this {
    if (this.tools.has(tool.name)) throw new Error(`Tool '${tool.name}' is already registered`);
    this.tools.set(tool.name, tool);
    return this;
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  /** A smaller registry holding only these tools. */
  subset(names: readonly string[]): ToolRegistry {
    const r = new ToolRegistry();
    for (const n of names) {
      const t = this.tools.get(n);
      if (!t) throw new Error(`subset: unknown tool '${n}'`);
      r.register(t);
    }
    return r;
  }

  /** The schemas the model sees. */
  specs(): ToolSpec[] {
    return [...this.tools.values()].map(({ name, description, parameters }) => ({ name, description, parameters }));
  }

  async execute(call: ToolCall, base?: Partial<ToolContext>): Promise<ExecResult> {
    const started = Date.now();
    const done = (output: string, isError: boolean): ExecResult => ({
      id: call.id,
      name: call.name,
      output: truncate(output),
      isError,
      ms: Date.now() - started,
    });

    // 1. exists? (list the real names so the model can self-correct)
    const tool = this.tools.get(call.name);
    if (!tool) return done(`unknown tool '${call.name}'. Available tools: ${[...this.tools.keys()].join(", ")}`, true);

    // Provider adapters flag unparseable JSON arguments here.
    if (call.argsError) return done(`could not parse arguments as JSON: ${call.argsError}`, true);

    // 2. valid args?
    const problem = validateArgs(tool.parameters, call.args);
    if (problem) return done(`invalid arguments: ${problem}`, true);

    // Each call gets its OWN abort signal: it fires if the run is cancelled OR this call times out.
    const ac = new AbortController();
    const parent = base?.signal;
    const onParentAbort = () => ac.abort();
    if (parent?.aborted) ac.abort();
    else parent?.addEventListener("abort", onParentAbort, { once: true });
    const ctx: ToolContext = { emit: () => {}, agent: "main", depth: 0, ...base, signal: ac.signal };

    let timer: NodeJS.Timeout | undefined;
    let gated = false;
    let args = call.args;
    try {
      // 2b. APPROVAL GATE. Happens BEFORE the timeout clock starts: a human may take minutes.
      let reason: string | null = null;
      try {
        reason = tool.approval?.(call.args, ctx) ?? null;
      } catch {
        reason = "the approval check itself failed, so a human must decide"; // fail closed
      }
      if (reason) {
        gated = true;
        const approvedArgs = structuredClone(call.args); // what runs later
        const req = {
          id: crypto.randomUUID(),
          agent: ctx.agent,
          tool: call.name,
          args: structuredClone(approvedArgs), // what the approver sees: a COPY, so it can't alter what will run
          reason,
          preview: safePreview(tool.preview?.(approvedArgs) ?? JSON.stringify(approvedArgs, null, 2)),
        };
        ctx.emit({ type: "approval_request", ...req });
        let d: Decision;
        try {
          d = await (ctx.run?.approve ?? failClosed)(req, ac.signal);
        } catch {
          d = { decision: "deny", by: "policy", note: "the approver failed" };
        }
        if (ac.signal.aborted && d.decision === "approve") d = { decision: "deny", by: "cancelled" }; // never act for a cancelled run
        ctx.emit({ type: "approval_result", id: req.id, decision: d.decision, by: d.by, note: d.note, agent: ctx.agent });
        audit({ kind: "approval", id: req.id, agent: ctx.agent, tool: call.name, args: req.args, reason, decision: d.decision, by: d.by, note: d.note });
        if (d.decision !== "approve") return done(denialMessage(d), true);
        args = approvedArgs; // run EXACTLY what the human approved
      }

      // 3-4. run with a timeout; convert any exception into an error result.
      const limit = tool.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          ac.abort(); // tell whatever is running to stop, THEN report the timeout
          reject(new Error(`timed out after ${limit}ms`));
        }, limit);
      });
      const output = await Promise.race([Promise.resolve(tool.run(args, ctx)), timeout]);
      if (tool.untrusted && ctx.run) ctx.run.tainted = true; // from now on this run has seen attacker-influenceable text
      if (tool.private && ctx.run) ctx.run.privateRead = true;
      if (gated) audit({ kind: "executed", tool: call.name, agent: ctx.agent, ok: true });
      return done(String(output), false);
    } catch (e: any) {
      if (gated) audit({ kind: "executed", tool: call.name, agent: ctx.agent, ok: false, error: e?.message ?? String(e) });
      return done(e?.message ?? String(e), true);
    } finally {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onParentAbort);
    }
  }
}

function denialMessage(d: Decision): string {
  switch (d.by) {
    case "user":
      return `the user denied this action${d.note ? `: "${d.note}"` : ""}. Do not retry it; tell the user what you could not do, or take a different approach.`;
    case "timeout":
      return "nobody answered the approval request in time, so the action was NOT performed. Do not retry; tell the user it needs their approval.";
    case "cancelled":
      return "the run was cancelled, so the action was NOT performed.";
    default:
      return `blocked: ${d.note ?? "approval is required but unavailable"}. The action was NOT performed.`;
  }
}

// 5. A 5MB file must not blow up the context window (or your bill).
function truncate(s: string): string {
  if (s.length <= MAX_OUTPUT_CHARS) return s;
  return `${s.slice(0, MAX_OUTPUT_CHARS)}\n…[truncated ${s.length - MAX_OUTPUT_CHARS} more characters]`;
}
