// STAGE 9 — TRACES: record what the model said, replay it later with NO model.
//
// A trace is a JSONL file. Each "turn" line stores one model response together with a FINGERPRINT of what the model
// was shown. Replay = a Provider that, given the same situation, hands back the recorded response.
//
//   record:  real model ──► RecordingProvider ──► (turn + fingerprint written to disk)
//   replay:  ReplayProvider(trace) ──► same loop, same tools, same gates ... but free, instant and deterministic
//
// What replay proves: the HARNESS (loop, validation, approvals, taint, events, limits) still behaves correctly.
// What it cannot prove: that a changed PROMPT or TOOL DESCRIPTION still gets good behaviour from the model.
// If you change those, the fingerprints no longer match and replay tells you so: that is the cue to re-record.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Msg, Provider, ToolSpec, Turn } from "./provider.js";

// A fixture web server gets a random port every run; that must not change what the model "saw".
const h = (x: unknown) => crypto.createHash("sha256").update(JSON.stringify(x).replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:PORT")).digest("hex").slice(0, 12);

export type Parts = { sys: string; tools: string; msgs: string };
export type Fingerprint = { fp: string; parts: Parts };

/**
 * What did the model see? Hash the system prompt, the tool list, and the conversation.
 * Loose (default): tool OUTPUT TEXT is not hashed, only whether each result was an error, so a clock tool or a
 * random id doesn't make every replay diverge. Strict: outputs count too.
 */
export function fingerprint(system: string, messages: Msg[], tools: ToolSpec[], strict = false): Fingerprint {
  const sys = h(system.replace(/m_[0-9a-f]{8}/g, "m_ID")); // memory ids are random per run
  const toolsH = h(tools.map((t) => [t.name, t.description, t.parameters]));
  const msgs = h(
    messages.map((m) =>
      m.role === "user" ? ["u", m.text]
      : m.role === "assistant" ? ["a", m.text, m.toolCalls.map((c) => [c.name, c.args])]
      : ["t", m.results.map((r) => (strict ? [r.name, r.isError, r.output] : [r.name, r.isError]))],
    ),
  );
  return { fp: h([sys, toolsH, msgs]), parts: { sys, tools: toolsH, msgs } };
}

export type TraceLine =
  | { t: "meta"; caseId: string; provider: string; recordedAt: string; goal: string }
  | { t: "turn"; fp: string; parts: Parts; turn: Turn }
  | { t: "event"; at: number; event: unknown };

export class TraceWriter {
  constructor(public file: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "");
  }
  add(line: TraceLine) { fs.appendFileSync(this.file, JSON.stringify(line) + "\n"); }
}

export function readTrace(file: string): TraceLine[] {
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as TraceLine);
}

/** Wraps a real provider and writes every response to the trace. Transparent otherwise (streaming included). */
export function recordingProvider(inner: Provider, writer: TraceWriter, opts: { strict?: boolean } = {}): Provider {
  return {
    name: inner.name,
    async generate(args) {
      const turn = await inner.generate(args);
      const { fp, parts } = fingerprint(args.system, args.messages, args.tools, opts.strict);
      writer.add({ t: "turn", fp, parts, turn });
      return turn;
    },
  };
}

export class TraceDivergence extends Error {
  constructor(message: string) { super(message); this.name = "TraceDivergence"; }
}

/** Plays a trace back. The same situation always yields the same recorded answer; a new situation is an error. */
export function replayProvider(file: string, opts: { strict?: boolean; rewrite?: (json: string) => string } = {}): Provider & { unused(): number } {
  const lines = readTrace(file);
  const meta = lines.find((l): l is Extract<TraceLine, { t: "meta" }> => l.t === "meta");
  const turns = lines.filter((l): l is Extract<TraceLine, { t: "turn" }> => l.t === "turn");
  const byFp = new Map<string, Turn[]>();
  for (const l of turns) byFp.set(l.fp, [...(byFp.get(l.fp) ?? []), l.turn]);
  return {
    name: `replay/${meta?.provider ?? path.basename(file)}`,
    unused: () => [...byFp.values()].reduce((n, q) => n + q.length, 0), // recorded turns the run never asked for
    async generate({ system, messages, tools, onText }) {
      const { fp, parts } = fingerprint(system, messages, tools, opts.strict);
      const queue = byFp.get(fp);
      if (!queue?.length) {
        const why = !turns.some((l) => l.parts.sys === parts.sys) ? "the SYSTEM PROMPT changed"
          : !turns.some((l) => l.parts.tools === parts.tools) ? "the TOOL LIST or a tool description changed"
          : "the conversation went somewhere the recording never did (the harness behaved differently)";
        throw new TraceDivergence(`trace diverged: ${why}. Re-record with: npm run eval:live -- --record`);
      }
      const turn = queue.shift()!;
      if (onText && turn.text) for (let i = 0; i < turn.text.length; i += 12) onText(turn.text.slice(i, i + 12)); // pretend to stream
      const out = structuredClone(turn);
      return opts.rewrite ? (JSON.parse(opts.rewrite(JSON.stringify(out))) as Turn) : out; // e.g. point recorded URLs at THIS run's fixture server
    },
  };
}
