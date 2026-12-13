// CONTRACT TEST: do the harness's real events drive the Lovable UI's real state logic correctly?
// Real server + real tools + scripted model → raw WebSocket JSON → UI's parseJarvisEvent + reducer.
import { test } from "node:test";
import assert from "node:assert/strict";
import WebSocket from "ws";
import { startServer } from "../src/server.js";
import type { Provider, Turn } from "../src/provider.js";
import { parseJarvisEvent, jarvisReducer, initialJarvisState, getActiveNodes, isOrbThinking, mapToolToNode, type JarvisState } from "./jarvis-state.js";
import { runAgent } from "../src/loop.js";
import { MemoryStore } from "../src/memory.js";
import { buildRegistry } from "../src/tools.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function demoModel(): Provider {
  return {
    name: "test/scripted",
    async generate({ messages }): Promise<Turn> {
      await new Promise((r) => setTimeout(r, 30));
      const turns = messages.filter((m) => m.role === "assistant").length;
      const c = (id: string, name: string, args: any) => ({ id, name, args });
      if (turns === 0) return { text: "", finish: "tool_use", raw: {}, toolCalls: [c("a", "read_file", { path: "notes.txt" }), c("b", "get_time", {})] };
      if (turns === 1) return { text: "", finish: "tool_use", raw: {}, toolCalls: [c("c", "calculate", { expression: "6*7" }), c("d", "read_file", { path: "../package.json" })] };
      return { text: "done: 42", finish: "done", raw: {}, toolCalls: [] };
    },
  };
}

async function collect(port: number, send: unknown[], until: string): Promise<string[]> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const raw: string[] = [];
  ws.on("message", (m) => raw.push(m.toString()));
  await new Promise<void>((res, rej) => { ws.once("open", () => res()); ws.once("error", rej); });
  for (const s of send) ws.send(JSON.stringify(s));
  for (let i = 0; i < 300 && !raw.some((r) => JSON.parse(r).type === until); i++) await new Promise((r) => setTimeout(r, 10));
  ws.close();
  return raw;
}

test("every harness event is recognised by the UI parser", async () => {
  const srv = await startServer({ port: 0, provider: demoModel() });
  const raw = await collect(srv.port, [{ type: "run", goal: "go" }], "final");
  await srv.close();
  const parsed = raw.map(parseJarvisEvent);
  assert.ok(parsed.every((e) => e !== null), `unparsed: ${raw.filter((_, i) => !parsed[i])}`);
  const types = new Set(parsed.map((e) => e!.type));
  for (const t of ["run_start", "model_start", "model_end", "tool_start", "tool_end", "final"]) assert.ok(types.has(t as any), `missing ${t}`);
});

test("replaying a real run through the UI reducer gives the right screen", async () => {
  const srv = await startServer({ port: 0, provider: demoModel() });
  const raw = await collect(srv.port, [{ type: "run", goal: "go" }], "final");
  await srv.close();

  let state: JarvisState = initialJarvisState;
  const snapshots: { type: string; active: string[]; thinking: boolean }[] = [];
  for (const r of raw) {
    const ev = parseJarvisEvent(r)!;
    state = jarvisReducer(state, { type: "event", event: ev });
    snapshots.push({ type: ev.type, active: [...getActiveNodes(state)].sort(), thinking: isOrbThinking(state) });
  }

  // End state
  assert.equal(state.isRunning, false);
  assert.equal(state.finalText, "done: 42");
  assert.equal(state.provider, "test/scripted");
  assert.deepEqual(state.activeTools, {}); // nothing left glowing
  assert.deepEqual(state.nodeCounts, { web: 0, files: 2, memory: 0, calculator: 1, clock: 1, agents: 0 });
  assert.equal(state.nodeFlashes.calculator?.status, "success");
  assert.equal(state.nodeFlashes.clock?.status, "success");
  assert.equal(state.nodeFlashes.files?.status, "error"); // last files call hit the sandbox error

  // Parallel tools: files + clock glow at the same moment (after the 2nd tool_start of step 1)
  assert.ok(snapshots.some((s) => s.active.join() === "clock,files"), "files and clock should glow together");
  // Orb "thinking" is on during model calls and off at the end
  assert.ok(snapshots.some((s) => s.type === "model_start" && s.thinking));
  assert.equal(snapshots.at(-1)!.thinking, false);
});

test("server error messages (no seq/ts) still parse and stop the run", async () => {
  const srv = await startServer({ port: 0, provider: demoModel() });
  const raw = await collect(srv.port, [{ type: "run", goal: "" }], "error");
  await srv.close();
  const ev = parseJarvisEvent(raw[0])!;
  assert.equal(ev.type, "error");
  const state = jarvisReducer({ ...initialJarvisState, isRunning: true }, { type: "event", event: ev });
  assert.equal(state.isRunning, false);
});

test("memory: remember tool + memory_recall event light the Memory node in the UI", async () => {
  const mem = new MemoryStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "uic-")), "m.json"));
  const reg = buildRegistry(mem);
  const raw: string[] = [];
  const emit = (e: unknown) => raw.push(JSON.stringify({ seq: raw.length + 1, ts: Date.now(), ...(e as object) }));
  const model = (script: (n: number, goal: string) => Turn): Provider => {
    let n = 0;
    return { name: "test/mem", async generate({ messages }) { return script(++n, (messages.find((m) => m.role === "user") as any).text); } };
  };

  // Run 1 saves a note via the remember tool; the UI should map it to the memory node.
  await runAgent("remember my dog is Bruno", { emit, registry: reg, memory: mem, provider: model((n) => n === 1
    ? { text: "", finish: "tool_use", raw: {}, toolCalls: [{ id: "r", name: "remember", args: { text: "User's dog is named Bruno" } }] }
    : { text: "saved", finish: "done", raw: {}, toolCalls: [] }) });
  let state: JarvisState = initialJarvisState;
  for (const r of raw) state = jarvisReducer(state, { type: "event", event: parseJarvisEvent(r)! });
  assert.equal(state.nodeCounts.memory, 1);
  assert.equal(state.nodeFlashes.memory?.status, "success");
  assert.equal(mapToolToNode("remember"), "memory");
  assert.equal(mapToolToNode("forget"), "memory");

  // Run 2 recalls it: the server emits memory_recall, which the UI must PARSE (not drop) and count.
  raw.length = 0;
  await runAgent("what is my dog called?", { emit, registry: reg, memory: mem, provider: model(() => ({ text: "Bruno", finish: "done", raw: {}, toolCalls: [] })) });
  const events = raw.map(parseJarvisEvent);
  assert.ok(events.every((e) => e !== null), "UI parser dropped an event type");
  assert.ok(events.some((e) => e!.type === "memory_recall"));
  state = initialJarvisState;
  for (const e of events) state = jarvisReducer(state, { type: "event", event: e! });
  assert.equal(state.nodeCounts.memory, 1);
  assert.equal(state.finalText, "Bruno");
});

test("multi-agent run: the UI shows the plan, parallel sub-agents, a single completion, and no id collisions", async () => {
  const m = new MemoryStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "uic-")), "m.json"));
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const tc = (id: string, name: string, args: any) => ({ id, name, args });
  const provider: Provider = {
    name: "test/team",
    async generate({ system, messages }): Promise<Turn> {
      await sleep(25);
      const role = /^You are an? (\w+) sub-agent/.exec(system)?.[1];
      const turns = messages.filter((x) => x.role === "assistant").length;
      if (role === "analyst") return turns === 0 ? { text: "", finish: "tool_use", raw: {}, toolCalls: [tc("c0", "calculate", { expression: "6*7" })] } : { text: "42", finish: "done", raw: {}, toolCalls: [] };
      if (role === "researcher") return turns === 0 ? { text: "", finish: "tool_use", raw: {}, toolCalls: [tc("c0", "read_file", { path: "../x" })] } : { text: "could not read", finish: "done", raw: {}, toolCalls: [] }; // SAME id "c0" as the analyst
      if (turns === 0) return { text: "", finish: "tool_use", raw: {}, toolCalls: [
        tc("p", "make_plan", { steps: ["compute", "read"] }),
        tc("d1", "delegate_task", { role: "analyst", task: "compute 6*7" }),
        tc("d2", "delegate_task", { role: "researcher", task: "read a file" }),
      ] };
      return { text: "all done", finish: "done", raw: {}, toolCalls: [] };
    },
  };
  const raw: string[] = [];
  await runAgent("team up", { provider, registry: buildRegistry(m), memory: m, emit: (e) => raw.push(JSON.stringify({ seq: raw.length + 1, ts: Date.now(), ...(e as object) })) });

  const events = raw.map(parseJarvisEvent);
  assert.ok(events.every((e) => e !== null), `UI dropped: ${raw.filter((_, i) => !events[i]).map((r) => JSON.parse(r).type)}`);

  let state: JarvisState = initialJarvisState;
  let maxRunning = 0, maxThinking = 0, agentsGlowedWhileRunning = false, thinkingDuringWorkers = true;
  for (const e of events) {
    state = jarvisReducer(state, { type: "event", event: e! });
    const running = Object.keys(state.runningAgents).length;
    maxRunning = Math.max(maxRunning, running);
    maxThinking = Math.max(maxThinking, Object.keys(state.thinkingAgents).length);
    if (running > 0 && getActiveNodes(state).has("agents")) agentsGlowedWhileRunning = true;
    if (running > 0 && !isOrbThinking(state)) thinkingDuringWorkers = false; // orb must not go idle while workers run
  }

  assert.deepEqual(state.plan, ["compute", "read"]);
  assert.equal(maxRunning, 2); // both sub-agents running at once
  assert.ok(maxThinking >= 2, "parallel workers should both count as thinking");
  assert.ok(agentsGlowedWhileRunning, "Agents node glows while workers run");
  assert.ok(thinkingDuringWorkers, "orb stays active while any worker is running");
  assert.deepEqual(state.subAgents, [{ id: "a1:analyst", status: "ok" }, { id: "a2:researcher", status: "ok" }]);

  // end state: exactly one completion, nothing left glowing, stats shown
  assert.equal(state.isRunning, false);
  assert.equal(state.finalText, "all done");
  assert.deepEqual(state.finalStats, { modelCalls: 6, delegations: 2 });
  assert.deepEqual(state.activeTools, {});
  assert.deepEqual(state.runningAgents, {});
  assert.deepEqual(state.thinkingAgents, {});
  assert.equal(events.filter((e) => e!.type === "final").length, 1);

  // both workers' tool calls used the model-side id "c0"; unique event ids keep them separate
  assert.equal(state.nodeCounts.calculator, 1);
  assert.equal(state.nodeCounts.files, 1);
  assert.equal(state.nodeFlashes.files?.status, "error"); // researcher's sandbox error
  assert.equal(state.nodeFlashes.calculator?.status, "success");
  assert.ok(state.nodeCounts.agents >= 2);
});

test("approval round trip over a real WebSocket: UI parses the request, answers it, and the write only happens after approve", async () => {
  const ws_dir = fs.mkdtempSync(path.join(os.tmpdir(), "s7c-"));
  const m = new MemoryStore(path.join(ws_dir, "m.json"));
  const registry = buildRegistry(m, { workspace: path.join(ws_dir, "w") });
  const provider: Provider = {
    name: "test/approval",
    async generate({ messages }): Promise<Turn> {
      const done = messages.some((x) => x.role === "tool");
      return done
        ? { text: "saved", finish: "done", raw: {}, toolCalls: [] }
        : { text: "", finish: "tool_use", raw: {}, toolCalls: [{ id: "w", name: "write_file", args: { path: "a.txt", content: "hello" } }] };
    },
  };
  const { port, close } = await startServer({ port: 0, provider, registry, memory: m, approvalTimeoutMs: 5000 } as any);
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  let state: JarvisState = initialJarvisState;
  const sawWhilePending: { orbThinking: boolean; fileExists: boolean }[] = [];
  const finished = new Promise<void>((resolve) => {
    ws.on("message", (data) => {
      const ev = parseJarvisEvent(String(data));
      assert.ok(ev, `UI dropped ${data}`);
      state = jarvisReducer(state, { type: "event", event: ev! });
      if (ev!.type === "approval_request") {
        sawWhilePending.push({ orbThinking: isOrbThinking(state), fileExists: fs.existsSync(path.join(ws_dir, "w", "a.txt")) });
        ws.send(JSON.stringify({ type: "approve", id: ev!.id, decision: "approve" }));
      }
      if (ev!.type === "final") resolve();
    });
  });
  await new Promise((r) => ws.once("open", r));
  ws.send(JSON.stringify({ type: "run", goal: "write it" }));
  await finished;
  ws.close(); await close?.();

  assert.deepEqual(sawWhilePending, [{ orbThinking: false, fileExists: false }]); // amber wait; nothing written yet
  assert.deepEqual(state.pendingApprovals, []);
  assert.equal(state.finalText, "saved");
  assert.equal(fs.readFileSync(path.join(ws_dir, "w", "a.txt"), "utf8"), "hello");
  assert.equal(state.nodeCounts.files, 1); // write_file lights the Files node
});

test("voice: run with voice:true makes the real server emit `speech`, and the UI reducer keeps it (typed runs get none)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "s8c-"));
  const m = new MemoryStore(path.join(dir, "m.json"));
  const systems: string[] = [];
  const provider: Provider = {
    name: "test/voice",
    async generate({ system }): Promise<Turn> { systems.push(system); return { text: "## Total\n**37,100** — see https://x.io", finish: "done", raw: {}, toolCalls: [] }; },
  };
  const { port, close } = await startServer({ port: 0, provider, registry: buildRegistry(m, { workspace: dir }), memory: m } as any);
  const runOnce = async (voice: boolean) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    let st: JarvisState = initialJarvisState;
    const done = new Promise<void>((res) => ws.on("message", (d) => {
      const ev = parseJarvisEvent(String(d)); assert.ok(ev);
      st = jarvisReducer(st, { type: "event", event: ev! });
      if (ev!.type === "final") res();
    }));
    await new Promise((r) => ws.once("open", r));
    ws.send(JSON.stringify(voice ? { type: "run", goal: "total?", voice: true } : { type: "run", goal: "total?" }));
    await done; ws.close();
    return st;
  };
  const spoken = await runOnce(true), typed = await runOnce(false);
  await close();
  assert.match(spoken.finalSpeech ?? "", /37,100/);
  assert.doesNotMatch(spoken.finalSpeech ?? "", /[#*]|https?:/);
  assert.match(spoken.finalText ?? "", /\*\*37,100\*\*/); // the screen keeps the full text
  assert.equal(typed.finalSpeech, null);
  assert.ok(/HEAR/.test(systems[0]) && !/HEAR/.test(systems[1]));
});

test("streaming speech: the real server sends speech_chunk sentences before final, and the UI parser/reducer accept them without changing run state", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "s8d-"));
  const m = new MemoryStore(path.join(dir, "m.json"));
  const provider: Provider = {
    name: "test/stream",
    async generate({ onText }): Promise<Turn> {
      const text = "Your total is 37,100 rupees. Flights are the biggest part.";
      if (onText) for (let i = 0; i < text.length; i += 9) onText(text.slice(i, i + 9));
      return { text, finish: "done", raw: {}, toolCalls: [] };
    },
  };
  const { port, close } = await startServer({ port: 0, provider, registry: buildRegistry(m, { workspace: dir }), memory: m } as any);
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  let st: JarvisState = initialJarvisState;
  const order: string[] = []; const runningAtChunk: boolean[] = [];
  const done = new Promise<void>((res) => ws.on("message", (d) => {
    const ev = parseJarvisEvent(String(d)); assert.ok(ev, `UI dropped ${d}`);
    st = jarvisReducer(st, { type: "event", event: ev! });
    if (ev!.type === "speech_chunk") { order.push((ev as any).text); runningAtChunk.push(st.isRunning); }
    if (ev!.type === "final") { order.push("FINAL"); res(); }
  }));
  await new Promise((r) => ws.once("open", r));
  ws.send(JSON.stringify({ type: "run", goal: "total?", voice: true }));
  await done; ws.close(); await close();
  assert.deepEqual(order, ["Your total is 37,100 rupees.", "Flights are the biggest part.", "FINAL"]);
  assert.deepEqual(runningAtChunk, [true, true]); // chunks arrive mid-run and don't end it
  assert.equal(st.finalText, "Your total is 37,100 rupees. Flights are the biggest part.");
});

test("live voice: every JSON message of a real live session is accepted by the UI parser and none of them disturbs run state", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "s8e-"));
  const m = new MemoryStore(path.join(dir, "m.json"));
  let emitStt: (e: any) => void = () => {};
  const stt = (onEvent: any) => { emitStt = onEvent; return { send() {}, close() {} }; };
  const tts = { sampleRate: 24000, async *stream() { yield new Uint8Array([1, 0, 2, 0]); } };
  const provider: Provider = {
    name: "test/live",
    async generate({ onText, signal }): Promise<Turn> {
      onText?.("Here is the answer. ");
      await new Promise((_, rej) => { const f = () => rej(Object.assign(new Error("a"), { name: "AbortError" })); if (signal?.aborted) f(); else signal?.addEventListener("abort", f); });
      return { text: "", finish: "done", raw: {}, toolCalls: [] };
    },
  };
  const { port, close } = await startServer({ port: 0, provider, registry: buildRegistry(m, { workspace: dir }), memory: m, liveVoice: { stt, tts } } as any);
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const raw: string[] = []; let audioFrames = 0;
  ws.on("message", (d, bin) => { if (bin) audioFrames++; else raw.push(String(d)); });
  await new Promise((r) => ws.once("open", r));
  const until = async (pred: () => boolean) => { for (let i = 0; i < 300 && !pred(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(pred(), `timeout, saw ${raw.map((x) => JSON.parse(x).type)}`); };
  ws.send(JSON.stringify({ type: "voice_start" }));
  await until(() => raw.some((r) => r.includes("voice_ready")));
  emitStt({ type: "partial", text: "tell me" });
  emitStt({ type: "final", text: "tell me everything" });
  await until(() => raw.some((r) => r.includes("speech_chunk")));
  emitStt({ type: "speech_started" });
  await until(() => raw.some((r) => r.includes("cancelled")));
  ws.send(JSON.stringify({ type: "voice_stop" }));
  await until(() => raw.some((r) => r.includes("voice_stopped")));
  ws.close(); await close();

  const events = raw.map(parseJarvisEvent);
  assert.ok(events.every((e) => e !== null), `UI dropped: ${raw.filter((_, i) => !events[i])}`);
  const types = events.map((e) => e!.type);
  for (const t of ["voice_ready", "transcript", "audio_stop", "barge_in", "speech_chunk", "cancelled", "voice_stopped"]) assert.ok(types.includes(t as any), `missing ${t}`);
  assert.ok(audioFrames >= 1);
  let st: JarvisState = initialJarvisState;
  for (const e of events) st = jarvisReducer(st, { type: "event", event: e! });
  assert.equal(st.isRunning, false); // ended by `cancelled`, not by any voice event
  assert.equal(st.finalText, null);
});
