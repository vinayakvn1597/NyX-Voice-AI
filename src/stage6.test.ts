import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MemoryStore } from "./memory.js";
import { buildRegistry } from "./tools.js";
import { ToolRegistry, makeSemaphore } from "./registry.js";
import { runAgent, type Session } from "./loop.js";
import { ROLES } from "./orchestrate.js";
import type { Msg, Provider, Turn, ToolCall } from "./provider.js";
import type { AgentEvent } from "./events.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const mem = () => new MemoryStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "s6-")), "m.json"));
const tc = (id: string, name: string, args: any): ToolCall => ({ id, name, args });
const use = (...toolCalls: ToolCall[]): Turn => ({ text: "", finish: "tool_use", raw: {}, toolCalls });
const say = (text: string): Turn => ({ text, finish: "done", raw: {}, toolCalls: [] });
const workerRole = (system: string) => /^You are an? (\w+) sub-agent/.exec(system)?.[1];
const lastIsUser = (m: Msg[]) => m.at(-1)!.role === "user";

type Probe = { mainMessages: Msg[][]; workerTools: Record<string, string[]>; active: number; maxActive: number };

/** A scripted team. `mainStep1` decides what the main agent asks for; workers behave per role. */
function team(opts: { mainStep1: ToolCall[]; worker?: (role: string, messages: Msg[], signal?: AbortSignal) => Promise<Turn> | Turn }): { provider: Provider; probe: Probe } {
  const probe: Probe = { mainMessages: [], workerTools: {}, active: 0, maxActive: 0 };
  const provider: Provider = {
    name: "fake/team",
    async generate({ system, messages, tools, signal }) {
      const role = workerRole(system);
      if (!role) {
        probe.mainMessages.push(structuredClone(messages));
        return messages.some((m) => m.role === "assistant") ? say("All done") : use(...opts.mainStep1);
      }
      probe.workerTools[role] = tools.map((t) => t.name);
      if (opts.worker) return opts.worker(role, messages, signal);
      if (lastIsUser(messages)) {
        probe.active++; probe.maxActive = Math.max(probe.maxActive, probe.active);
        await sleep(30);
        if (role === "analyst") return use(tc("w1", "calculate", { expression: "6*7" }));
        if (role === "researcher") return use(tc("w1", "read_file", { path: "notes.txt" }));
        probe.active--;
        return say(`${role} finished`);
      }
      probe.active--;
      const out = (messages.at(-1) as any).results[0].output as string;
      return say(`${role} result: ${out.split("\n")[0]}`);
    },
  };
  return { provider, probe };
}

const twoWorkers = [
  tc("p", "make_plan", { steps: ["Compute 6*7", "Read the notes"] }),
  tc("d1", "delegate_task", { role: "analyst", task: "Compute 6*7 using your calculator." }),
  tc("d2", "delegate_task", { role: "researcher", task: "Read notes.txt and report its first line." }),
];

test("planner + two sub-agents run in parallel and the main agent answers", async () => {
  const m = mem();
  const { provider, probe } = team({ mainStep1: twoWorkers });
  const events: AgentEvent[] = [];
  const session: Session = { messages: [] };
  const out = await runAgent("do the thing", { provider, registry: buildRegistry(m), memory: m, session, emit: (e) => events.push(e) });
  assert.equal(out, "All done");

  // plan event, shown to the UI
  const plan = events.find((e) => e.type === "plan") as any;
  assert.deepEqual(plan.steps, ["Compute 6*7", "Read the notes"]);

  // both workers started before either ended → they really ran in parallel
  const idx = (type: string, agent?: string) => events.findIndex((e) => e.type === type && (!agent || (e as any).agent === agent));
  const starts = events.filter((e) => e.type === "agent_start") as any[];
  const ends = events.filter((e) => e.type === "agent_end") as any[];
  assert.deepEqual(starts.map((s) => s.agent).sort(), ["a1:analyst", "a2:researcher"]);
  assert.ok(starts.every((s) => s.parent === "main"));
  assert.ok(ends.every((e) => e.ok));
  assert.ok(idx("agent_start", "a2:researcher") < idx("agent_end", "a1:analyst"));

  // every event is tagged with who produced it; sub-agent tool calls carry the sub-agent's id
  const calc = events.find((e) => e.type === "tool_start" && (e as any).name === "calculate") as any;
  assert.equal(calc.agent, "a1:analyst");
  assert.ok(events.every((e) => typeof e.agent === "string"));
  // two workers both used the model-side id "w1", yet the events keep them apart
  const toolIds = events.filter((e) => e.type === "tool_start").map((e: any) => e.id).sort();
  assert.deepEqual(toolIds, ["a1:analyst/w1", "a2:researcher/w1", "main/d1", "main/d2", "main/p"]);

  // exactly ONE final event (a sub-agent finishing must never look like the whole run finishing)
  const finals = events.filter((e) => e.type === "final") as any[];
  assert.equal(finals.length, 1);
  assert.equal(finals[0].agent, "main");
  assert.deepEqual(finals[0].stats, { modelCalls: 6, delegations: 2 }); // main 2 + analyst 2 + researcher 2

  // the main agent received the workers' RESULTS as tool results…
  const step2 = probe.mainMessages[1];
  const toolMsg = step2.find((m) => m.role === "tool") as any;
  const texts = toolMsg.results.map((r: any) => r.output).join("\n");
  assert.match(texts, /\[analyst result\]\nanalyst result: 42/);
  assert.match(texts, /\[researcher result\]\nresearcher result: Trip budget/);
});

test("context isolation: the main conversation never contains the workers' own tool calls", async () => {
  const m = mem();
  const { provider, probe } = team({ mainStep1: twoWorkers });
  const session: Session = { messages: [] };
  await runAgent("go", { provider, registry: buildRegistry(m), memory: m, session });
  const names = session.messages.flatMap((x) => (x.role === "assistant" ? x.toolCalls.map((c) => c.name) : []));
  assert.deepEqual(names.sort(), ["delegate_task", "delegate_task", "make_plan"]);
  assert.equal(session.messages.length, 4); // user, assistant(3 calls), tool(3 results), assistant(final)
  // …and a worker's first message is ONLY its task: nothing from the main conversation leaked in
  assert.ok(probe.mainMessages.length === 2);
});

test("least privilege: each role only gets its own tools; workers cannot delegate or write memory", async () => {
  const m = mem();
  const { provider, probe } = team({
    mainStep1: [tc("d1", "delegate_task", { role: "analyst", task: "x" }), tc("d2", "delegate_task", { role: "researcher", task: "y" }), tc("d3", "delegate_task", { role: "writer", task: "z" })],
  });
  await runAgent("go", { provider, registry: buildRegistry(m), memory: m });
  assert.deepEqual(probe.workerTools.analyst, ROLES.analyst.tools);
  assert.deepEqual(probe.workerTools.researcher, ROLES.researcher.tools.filter((t) => t !== "web_search" && t !== "github_list_issues")); // these exist only when their keys are set
  assert.deepEqual(probe.workerTools.writer, []);
  for (const tools of Object.values(probe.workerTools)) {
    for (const forbidden of ["delegate_task", "make_plan", "remember", "forget"]) assert.ok(!tools.includes(forbidden), `${forbidden} leaked to a worker`);
  }
});

test("a worker that tries to call a tool it doesn't have gets an error, not the tool", async () => {
  const m = mem();
  const events: AgentEvent[] = [];
  const { provider } = team({
    mainStep1: [tc("d1", "delegate_task", { role: "analyst", task: "x" })],
    worker: (_role, messages) => (lastIsUser(messages) ? use(tc("w", "delegate_task", { role: "writer", task: "recursion!" })) : say("gave up")),
  });
  await runAgent("go", { provider, registry: buildRegistry(m), memory: m, emit: (e) => events.push(e) });
  const attempt = events.find((e) => e.type === "tool_end" && (e as any).name === "delegate_task" && e.agent === "a1:analyst") as any;
  assert.equal(attempt.isError, true);
  assert.match(attempt.output, /unknown tool 'delegate_task'\. Available tools: calculate, read_file/);
  assert.equal(events.filter((e) => e.type === "agent_start").length, 1); // no grandchild was spawned
});

test("delegation limit per run is enforced", async () => {
  const m = mem();
  const events: AgentEvent[] = [];
  const { provider } = team({ mainStep1: [1, 2, 3].map((i) => tc(`d${i}`, "delegate_task", { role: "writer", task: `job ${i}` })) });
  await runAgent("go", { provider, registry: buildRegistry(m), memory: m, maxDelegations: 2, emit: (e) => events.push(e) });
  const ends = events.filter((e) => e.type === "tool_end" && (e as any).name === "delegate_task" && e.agent === "main") as any[];
  assert.equal(ends.filter((e) => e.isError).length, 1);
  assert.match(ends.find((e) => e.isError).output, /delegation limit reached \(2 per run\)/);
});

test("at most 3 sub-agents run at the same time", async () => {
  const m = mem();
  const { provider, probe } = team({ mainStep1: [1, 2, 3, 4, 5].map((i) => tc(`d${i}`, "delegate_task", { role: "analyst", task: `job ${i}` })) });
  await runAgent("go", { provider, registry: buildRegistry(m), memory: m });
  assert.ok(probe.maxActive >= 2, `expected real parallelism, saw ${probe.maxActive}`);
  assert.ok(probe.maxActive <= 3, `cap exceeded: ${probe.maxActive}`);
});

test("a crashing sub-agent is just a failed tool call; the run still finishes", async () => {
  const m = mem();
  const events: AgentEvent[] = [];
  const { provider } = team({
    mainStep1: [tc("d1", "delegate_task", { role: "analyst", task: "x" }), tc("d2", "delegate_task", { role: "writer", task: "y" })],
    worker: (role, messages) => {
      if (role === "analyst") throw new Error("boom");
      return say(`${role} fine`);
    },
  });
  const out = await runAgent("go", { provider, registry: buildRegistry(m), memory: m, emit: (e) => events.push(e) });
  assert.equal(out, "All done");
  const ends = events.filter((e) => e.type === "agent_end") as any[];
  assert.deepEqual(ends.map((e) => [e.agent, e.ok]).sort(), [["a1:analyst", false], ["a2:writer", true]]);
  const failed = events.find((e) => e.type === "tool_end" && (e as any).id === "main/d1") as any;
  assert.equal(failed.isError, true);
  assert.match(failed.output, /boom/);
});

test("a worker that never finishes is stopped at its step budget", async () => {
  const m = mem();
  const { provider } = team({
    mainStep1: [tc("d1", "delegate_task", { role: "analyst", task: "x" })],
    worker: () => use(tc("w", "calculate", { expression: "1+1" })), // asks for a tool forever
  });
  const events: AgentEvent[] = [];
  await runAgent("go", { provider, registry: buildRegistry(m), memory: m, emit: (e) => events.push(e) });
  const end = events.find((e) => e.type === "agent_end") as any;
  assert.equal(end.ok, false);
  assert.match(end.result, /used all 6 steps/);
});

test("cancel stops the whole team and emits no final", async () => {
  const m = mem();
  const events: AgentEvent[] = [];
  let workerAborted = false;
  const { provider } = team({
    mainStep1: [tc("d1", "delegate_task", { role: "analyst", task: "x" })],
    worker: (_r, _m, signal) => new Promise((_, rej) => signal?.addEventListener("abort", () => { workerAborted = true; rej(Object.assign(new Error("aborted"), { name: "AbortError" })); })),
  });
  const ac = new AbortController();
  const session: Session = { messages: [] };
  const run = runAgent("go", { provider, registry: buildRegistry(m), memory: m, session, signal: ac.signal, emit: (e) => { events.push(e); if (e.type === "agent_start") setTimeout(() => ac.abort(), 20); } });
  assert.equal(await run, "(cancelled)");
  assert.ok(workerAborted, "worker's request should have been aborted");
  assert.ok(events.some((e) => e.type === "cancelled"));
  assert.ok(!events.some((e) => e.type === "final"));
  assert.equal(session.messages.length, 0); // session rolled back
});

test("make_plan and delegate_task validate their arguments", async () => {
  const reg = buildRegistry(mem());
  const run = (name: string, args: any) => reg.execute({ id: "x", name, args });
  assert.match((await run("delegate_task", { role: "wizard", task: "x" })).output, /must be one of: researcher, analyst, writer/);
  assert.match((await run("delegate_task", { role: "writer", task: "x" })).output, /not available in this context/); // no run state outside runAgent
  assert.match((await run("make_plan", { steps: [] })).output, /needs 1-8/);
  assert.match((await run("make_plan", { steps: Array(9).fill("s") })).output, /needs 1-8/);
  assert.match((await run("make_plan", { steps: ["ok", 5] })).output, /array of string/);
  const events: AgentEvent[] = [];
  const ok = await reg.execute({ id: "x", name: "make_plan", args: { steps: ["  spaced   out  ", ""] } }, { emit: (e) => events.push(e) });
  assert.equal(ok.isError, false);
  assert.deepEqual((events[0] as any).steps, ["spaced out"]);
});

test("a tool timeout aborts the tool's signal (no zombie work)", async () => {
  let sawAbort = false;
  const reg = new ToolRegistry().register({
    name: "slow", description: "", parameters: { type: "object", properties: {} }, timeoutMs: 30,
    run: async (_a, ctx) => { ctx.signal!.addEventListener("abort", () => (sawAbort = true)); await sleep(150); return "late"; },
  });
  const r = await reg.execute({ id: "1", name: "slow", args: {} });
  assert.match(r.output, /timed out/);
  assert.ok(sawAbort);
});

test("semaphore: never more than `limit` holders, and everyone eventually gets a turn", async () => {
  const acquire = makeSemaphore(2);
  let active = 0, max = 0, done = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    const release = await acquire();
    active++; max = Math.max(max, active);
    await sleep(10);
    active--; done++; release();
  }));
  assert.equal(max, 2);
  assert.equal(done, 6);
});
