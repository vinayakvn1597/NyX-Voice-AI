import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { toSpeech, splitSentences, VOICE_ADDENDUM } from "./voice.js";
import { runAgent } from "./loop.js";
import { MemoryStore } from "./memory.js";
import { buildRegistry } from "./tools.js";
import type { Provider } from "./provider.js";
import type { AgentEvent } from "./events.js";

test("toSpeech strips markdown, links, code, emoji and control characters", () => {
  const s = toSpeech("## Total\n- **Flights**: 18,500 ✈️\n- See [the notes](https://x.io/a) or https://evil.example/p\n```js\nrm -rf /\n```\n`calc`‮");
  assert.doesNotMatch(s, /[#*`\[\]✈‮]|https?:|rm -rf/);
  assert.match(s, /Flights/);
  assert.match(s, /the notes/);
  assert.match(s, /code omitted/);
});

test("toSpeech caps length at a sentence boundary and says there is more", () => {
  const long = Array.from({ length: 40 }, (_, i) => `Sentence number ${i} is here.`).join(" ");
  const s = toSpeech(long, 200);
  assert.ok(s.length < 260);
  assert.match(s, /more on screen/);
  assert.match(s, /here\. …and/);
});

test("splitSentences keeps decimals and splits on real sentence ends", () => {
  assert.deepEqual(splitSentences("It costs 3.5 dollars. Is that fine? Yes!"), ["It costs 3.5 dollars.", "Is that fine?", "Yes!"]);
  assert.deepEqual(splitSentences("no punctuation here"), ["no punctuation here"]);
  assert.deepEqual(splitSentences(""), []);
});

test("voice mode adds the brevity prompt and a speech field; text mode does neither", async () => {
  const run = async (voice: boolean) => {
    const systems: string[] = [];
    const events: AgentEvent[] = [];
    const provider: Provider = { name: "fake", async generate({ system }) { systems.push(system); return { text: "**Done** — see https://x.io", finish: "done", raw: {}, toolCalls: [] }; } };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "s8-"));
    const memory = new MemoryStore(path.join(dir, "m.json"));
    await runAgent("hi", { emit: (e) => events.push(e), provider, memory, registry: buildRegistry(memory, { workspace: dir }), voice });
    return { system: systems[0], final: events.find((e) => e.type === "final") as any };
  };
  const v = await run(true), t = await run(false);
  assert.ok(v.system.includes(VOICE_ADDENDUM.trim()));
  assert.equal(v.final.text, "**Done** — see https://x.io"); // screen text is untouched
  assert.doesNotMatch(v.final.speech, /\*|https?:/);
  assert.ok(!t.system.includes(VOICE_ADDENDUM.trim()));
  assert.equal(t.final.speech, undefined);
});

// ---------------- Stage 8b: streaming ----------------
import { SentenceChunker } from "./voice.js";
import { readOpenAIStream } from "./providers/openrouter.js";
import { withRetry, isRetryable } from "./retry.js";

const sse = (...chunks: string[]) =>
  new ReadableStream<Uint8Array>({ start(c) { const e = new TextEncoder(); for (const x of chunks) c.enqueue(e.encode(x)); c.close(); } });
const d = (o: any) => `data: ${JSON.stringify(o)}\n\n`;

test("SentenceChunker emits whole sentences as deltas arrive, merges tiny fragments, flushes the rest", () => {
  const c = new SentenceChunker();
  const got: string[] = [];
  for (const piece of ["The trip cos", "ts 3.5 lakh. Fli", "ghts are 18,500", ". 1", ". Hotel is next", "? Yes", " it is"]) got.push(...c.push(piece));
  got.push(...c.flush());
  assert.deepEqual(got, ["The trip costs 3.5 lakh.", "Flights are 18,500.", "1. Hotel is next?", "Yes it is"]);
});

test("readOpenAIStream rebuilds text and fragmented tool calls, ignoring keep-alives, split lines and CRLF", async () => {
  const deltas: string[] = [];
  const full =
    ": OPENROUTER PROCESSING\n\n" +
    d({ choices: [{ delta: { content: "Let me " } }] }) +
    d({ choices: [{ delta: { content: "check." } }] }) +
    d({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "calc", arguments: "{\"expr" } }] } }] }) +
    d({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "ession\":\"1+1\"}" } }] } }] }) +
    d({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }) +
    "data: [DONE]\n\n";
  // slice mid-line to prove the line buffer works
  const r = await readOpenAIStream(sse(full.slice(0, 77), full.slice(77, 200).replace(/\n/g, "\r\n"), full.slice(200)), (x) => deltas.push(x));
  assert.deepEqual(deltas, ["Let me ", "check."]);
  assert.equal(r.message.content, "Let me check.");
  assert.deepEqual(r.message.tool_calls, [{ id: "c1", type: "function", function: { name: "calc", arguments: "{\"expression\":\"1+1\"}" } }]);
  assert.equal(r.finish_reason, "tool_calls");
});

test("a mid-stream error event becomes an error carrying its status", async () => {
  await assert.rejects(readOpenAIStream(sse(d({ choices: [{ delta: { content: "Hi" } }] }), d({ error: { code: 502, message: "upstream" } }))), /502/);
});

test("an error after text was streamed is NOT retried (it would be spoken twice)", async () => {
  assert.equal(isRetryable(Object.assign(new Error("x"), { status: 503 })), true);
  assert.equal(isRetryable(Object.assign(new Error("x"), { status: 503, streamed: true })), false);
  let calls = 0;
  await assert.rejects(withRetry(async () => { calls++; throw Object.assign(new Error("x"), { status: 503, streamed: true }); }, { sleep: async () => {} }));
  assert.equal(calls, 1);
});

test("voice run streams speech_chunk events per sentence BEFORE the final event; typed runs stream none", async () => {
  const run = async (voice: boolean) => {
    const events: AgentEvent[] = [];
    const provider: Provider = {
      name: "fake/stream",
      async generate({ onText }) {
        const text = "**Total** is 37,100 rupees. Flights are the biggest part. Anything else?";
        if (onText) for (let i = 0; i < text.length; i += 7) onText(text.slice(i, i + 7));
        return { text, finish: "done", raw: {}, toolCalls: [] };
      },
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "s8b-"));
    const memory = new MemoryStore(path.join(dir, "m.json"));
    await runAgent("hi", { emit: (e) => events.push(e), provider, memory, registry: buildRegistry(memory, { workspace: dir }), voice });
    return events;
  };
  const v = await run(true), t = await run(false);
  const chunks = v.filter((e) => e.type === "speech_chunk").map((e: any) => e.text);
  assert.deepEqual(chunks, ["Total is 37,100 rupees.", "Flights are the biggest part.", "Anything else?"]);
  assert.ok(v.findIndex((e) => e.type === "speech_chunk") < v.findIndex((e) => e.type === "final"));
  assert.equal(t.filter((e) => e.type === "speech_chunk").length, 0);
});

test("sub-agents never speak: only the main agent streams speech", async () => {
  const events: AgentEvent[] = [];
  const provider: Provider = {
    name: "fake/team",
    async generate({ system, messages, onText }) {
      if (/^You are an? \w+ sub-agent/.test(system)) { assert.equal(onText, undefined); return { text: "worker done.", finish: "done", raw: {}, toolCalls: [] }; }
      if (messages.some((m) => m.role === "tool")) { onText?.("All finished here. "); return { text: "All finished here.", finish: "done", raw: {}, toolCalls: [] }; }
      return { text: "", finish: "tool_use", raw: {}, toolCalls: [{ id: "d", name: "delegate_task", args: { role: "analyst", task: "Compute 2+2 with your calculator." } }] };
    },
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "s8b-"));
  const memory = new MemoryStore(path.join(dir, "m.json"));
  await runAgent("go", { emit: (e) => events.push(e), provider, memory, registry: buildRegistry(memory, { workspace: dir }), voice: true });
  assert.deepEqual(events.filter((e) => e.type === "speech_chunk").map((e: any) => e.agent), ["main"]);
});
