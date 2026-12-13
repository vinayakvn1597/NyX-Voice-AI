import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MemoryStore } from "./memory.js";
import { buildRegistry } from "./tools.js";
import { runAgent } from "./loop.js";
import { readOpenAIStream } from "./providers/openrouter.js";
import { summarize, maxTokens, type RunRecord } from "./evals/graders.js";
import { compareBaseline } from "./evals/runner.js";
import type { Provider, Turn, ToolCall } from "./provider.js";
import type { AgentEvent } from "./events.js";

const tc = (id: string, name: string, args: any): ToolCall => ({ id, name, args });
const use = (usage: Turn["usage"], ...toolCalls: ToolCall[]): Turn => ({ text: "", finish: "tool_use", raw: {}, toolCalls, usage });
const say = (text: string, usage?: Turn["usage"]): Turn => ({ text, finish: "done", raw: {}, toolCalls: [], usage });
const mem = () => new MemoryStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "s12-")), "m.json"));

async function go(provider: Provider, maxTokens?: number) {
  const events: AgentEvent[] = [];
  const m = mem();
  const text = await runAgent("go", { provider, registry: buildRegistry(m, { web: false, calendar: false }), memory: m, maxTokens, emit: (e) => events.push(e) });
  return { events, text, final: events.find((e) => e.type === "final") as any };
}

test("usage is summed across model calls and reported on model_end and final.stats", async () => {
  let n = 0;
  const provider: Provider = { name: "fake", async generate() {
    return n++ === 0 ? use({ inputTokens: 100, outputTokens: 20, costUsd: 0.001 }, tc("1", "calculate", { expression: "1+1" })) : say("2", { inputTokens: 150, outputTokens: 5, costUsd: 0.002 });
  } };
  const r = await go(provider);
  assert.deepEqual(r.final.stats, { modelCalls: 2, delegations: 0, inputTokens: 250, outputTokens: 25, costUsd: 0.003 });
  assert.deepEqual(r.events.filter((e) => e.type === "model_end").map((e: any) => e.usage.inputTokens), [100, 150]);
});

test("providers that report no usage still work (no stats fields appear)", async () => {
  const r = await go({ name: "fake", generate: async () => say("hi") });
  assert.equal(r.final.stats.inputTokens, undefined);
});

test("TOKEN BUDGET: a looping model is stopped before another call is made", async () => {
  let calls = 0;
  const provider: Provider = { name: "fake", async generate() { calls++; return use({ inputTokens: 600, outputTokens: 100 }, tc(`c${calls}`, "get_time", {})); } };
  const r = await go(provider, 2000);
  // 700 per call: after 3 calls we are at 2100 >= 2000, so the 4th call is never made.
  assert.equal(calls, 3);
  assert.match(r.text, /token budget of 2000/);
  assert.equal(r.final.stats.inputTokens, 1800);
});

test("budget 0 means unlimited", async () => {
  let calls = 0;
  const provider: Provider = { name: "fake", async generate() { calls++; return calls < 4 ? use({ inputTokens: 1e6, outputTokens: 0 }, tc(`c${calls}`, "get_time", {})) : say("done"); } };
  const r = await go(provider, 0);
  assert.equal(calls, 4);
  assert.equal(r.text, "done");
});

test("sub-agent usage counts against the SAME budget as the main agent", async () => {
  const provider: Provider = { name: "fake", async generate({ messages, system }) {
    const isWorker = /^You are a \w+ sub-agent/.test(system);
    if (isWorker) return say("worker result", { inputTokens: 900, outputTokens: 100 });
    const last = messages.at(-1) as any;
    if (last.results) return say("never reached when over budget", { inputTokens: 10, outputTokens: 1 });
    return use({ inputTokens: 10, outputTokens: 1 }, tc("d", "delegate_task", { role: "writer", task: "write" }));
  } };
  const r = await go(provider, 500);
  // main used 11, the worker 1000 → over budget → main's next model call is refused.
  assert.match(r.text, /token budget of 500/);
  assert.equal(r.final.stats.delegations, 1);
});

test("OpenAI-style stream: the usage chunk (no choices) is captured", async () => {
  const sse = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}`,
    `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 42, completion_tokens: 7, cost: 0.0004 } })}`,
    "data: [DONE]", "",
  ].join("\n");
  const body = new Response(sse).body!;
  const r = await readOpenAIStream(body);
  assert.equal(r.message.content, "hi");
  assert.deepEqual(r.usage, { prompt_tokens: 42, completion_tokens: 7, cost: 0.0004 });
});

test("evals: summarize totals tokens; maxTokens grader; baseline flags a token jump", () => {
  const events: AgentEvent[] = [
    { type: "model_end", step: 1, ms: 1, finish: "tool_use", toolCalls: 1, text: "", usage: { inputTokens: 800, outputTokens: 50, costUsd: 0.001 } },
    { type: "model_end", step: 2, ms: 1, finish: "done", toolCalls: 0, text: "", usage: { inputTokens: 900, outputTokens: 50 } },
  ];
  const s = summarize(events);
  assert.equal(s.tokens, 1800);
  assert.equal(s.costUsd, 0.001);
  const rec = { ...s } as RunRecord;
  assert.equal(maxTokens(2000).run(rec), null);
  assert.match(maxTokens(1000).run(rec)!, /1800/);
  const res = (tokens: number) => ({ id: "a", kind: "capability" as const, trials: 1, passed: 1, failures: [], modelCalls: 2, ms: 1, tokens, costUsd: 0 });
  assert.deepEqual(compareBaseline([res(3000)], { a: { pass: true, modelCalls: 2, tokens: 1800 } }).map((n) => n.split(" ")[0]), ["TOKENS"]);
  assert.deepEqual(compareBaseline([res(1900)], { a: { pass: true, modelCalls: 2, tokens: 1800 } }), []);
  assert.deepEqual(compareBaseline([res(0)], { a: { pass: true, modelCalls: 2 } }), []); // old baselines have no token data
});
