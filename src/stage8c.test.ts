import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { UtteranceAssembler, type SttEvent, type SttFactory } from "./voice/stt.js";
import { alignPcm16, type Tts } from "./voice/tts.js";
import { SpeechPlayer } from "./voice/live.js";
import { startServer } from "./server.js";
import { MemoryStore } from "./memory.js";
import { buildRegistry } from "./tools.js";
import type { Provider, Turn } from "./provider.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const results = (t: string, is_final: boolean, speech_final = false) => ({ type: "Results", is_final, speech_final, channel: { alternatives: [{ transcript: t }] } });

test("UtteranceAssembler: partials grow, finals join, speech_final ends the turn, UtteranceEnd is the fallback", () => {
  const a = new UtteranceAssembler();
  assert.deepEqual(a.handle({ type: "SpeechStarted" }), [{ type: "speech_started" }]);
  assert.deepEqual(a.handle(results("what is", false)), [{ type: "partial", text: "what is" }]);
  assert.deepEqual(a.handle(results("what is the", true)), [{ type: "partial", text: "what is the" }]);
  assert.deepEqual(a.handle(results("total", false)), [{ type: "partial", text: "what is the total" }]);
  assert.deepEqual(a.handle(results("total cost", true, true)), [{ type: "final", text: "what is the total cost" }]);
  assert.deepEqual(a.handle(results("", true, true)), []); // silence produces nothing
  a.handle(results("and flights", true));
  assert.deepEqual(a.handle({ type: "UtteranceEnd" }), [{ type: "final", text: "and flights" }]);
  assert.deepEqual(a.handle({ type: "UtteranceEnd" }), []);
  assert.deepEqual(a.handle({ type: "Metadata" }), []);
});

test("alignPcm16 never yields a half sample", async () => {
  async function* chunks() { yield new Uint8Array([1, 2, 3]); yield new Uint8Array([4]); yield new Uint8Array([5, 6, 7]); yield new Uint8Array([8]); }
  const out: number[][] = [];
  for await (const c of alignPcm16(chunks())) { assert.equal(c.length % 2, 0); out.push([...c]); }
  assert.deepEqual(out.flat(), [1, 2, 3, 4, 5, 6, 7, 8]);
});

function fakeTts(log: string[] = []): Tts {
  return {
    sampleRate: 24000,
    async *stream(text, signal) {
      log.push(`start:${text}`);
      yield new Uint8Array([text.length, 0, text.length, 0]);
      await sleep(15);
      if (signal.aborted) throw new Error("aborted");
      yield new Uint8Array([text.length, 1]);
      log.push(`end:${text}`);
    },
  };
}

test("SpeechPlayer speaks in order, one sentence at a time", async () => {
  const sent: number[] = [], log: string[] = [];
  const p = new SpeechPlayer(fakeTts(log), (b) => sent.push(b[0]), () => assert.fail("no error expected"));
  p.enqueue("aaa"); p.enqueue("bb"); p.enqueue("c");
  await sleep(150);
  assert.deepEqual(log, ["start:aaa", "end:aaa", "start:bb", "end:bb", "start:c", "end:c"]);
  assert.deepEqual(sent, [3, 3, 2, 2, 1, 1]);
});

test("SpeechPlayer.stop drops queued sentences, sends nothing more, and can speak again afterwards", async () => {
  const sent: number[] = [];
  const p = new SpeechPlayer(fakeTts(), (b) => sent.push(b[0]), () => {});
  p.enqueue("aaa"); p.enqueue("bb");
  await sleep(5);
  p.stop();
  const frozen = sent.length;
  await sleep(80);
  assert.equal(sent.length, frozen);
  p.enqueue("c"); // the old drain loop must not have wedged the player
  await sleep(80);
  assert.ok(sent.slice(frozen).includes(1));
});

test("SpeechPlayer reports TTS failure once and stops hammering", async () => {
  const errors: string[] = []; let calls = 0;
  const bad: Tts = { sampleRate: 24000, async *stream() { calls++; throw new Error("HTTP 401"); } };
  const p = new SpeechPlayer(bad, () => {}, (m) => errors.push(m));
  p.enqueue("one."); p.enqueue("two."); p.enqueue("three.");
  await sleep(50);
  assert.equal(calls, 1);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /401/);
});

// ---------- end to end over a real WebSocket, with fake speech providers ----------
async function harness(opts: { slowAnswer?: boolean; maxMs?: number; noProviders?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "s8c-"));
  const memory = new MemoryStore(path.join(dir, "m.json"));
  const sttAudio: Buffer[] = [];
  let emit: (e: SttEvent) => void = () => {};
  let sttClosed = false;
  const stt: SttFactory = (onEvent) => { emit = onEvent; return { send: (b) => sttAudio.push(b), close: () => { sttClosed = true; } }; };
  const goals: string[] = [];
  const provider: Provider = {
    name: "fake/live",
    async generate({ messages, onText, signal }): Promise<Turn> {
      goals.push((messages.filter((m) => m.role === "user").at(-1) as any).text);
      const text = "Four is the answer. Anything else?";
      if (onText) for (const piece of ["Four is the answer. ", "Anything else?"]) { onText(piece); await sleep(10); }
      if (opts.slowAnswer) await new Promise((_, rej) => {
        const fail = () => rej(Object.assign(new Error("aborted"), { name: "AbortError" }));
        if (signal?.aborted) fail(); else signal?.addEventListener("abort", fail); // (abort may already have happened while we streamed)
      });
      return { text, finish: "done", raw: {}, toolCalls: [] };
    },
  };
  const { port, close } = await startServer({
    port: 0, provider, registry: buildRegistry(memory, { workspace: dir }), memory,
    liveVoice: opts.noProviders ? null : { stt, tts: fakeTts() }, liveVoiceMaxMs: opts.maxMs,
  });
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const frames: { json?: any; audio?: number[] }[] = [];
  ws.on("message", (d, isBinary) => frames.push(isBinary ? { audio: [...(d as Buffer)] } : { json: JSON.parse(d.toString()) }));
  await new Promise((r) => ws.once("open", r));
  const types = () => frames.filter((f) => f.json).map((f) => f.json.type);
  const waitFor = async (pred: () => boolean, ms = 2000) => { const t0 = Date.now(); while (!pred()) { if (Date.now() - t0 > ms) assert.fail(`timeout; saw ${types()}`); await sleep(10); } };
  return { ws, frames, types, waitFor, sttAudio, goals, fire: (e: SttEvent) => emit(e), sttClosed: () => sttClosed, close: async () => { ws.close(); await close(); } };
}

test("live voice: mic audio goes to STT; a final transcript runs the agent; sentences come back as audio in order", async () => {
  const h = await harness();
  h.ws.send(JSON.stringify({ type: "voice_start" }));
  await h.waitFor(() => h.types().includes("voice_ready"));
  assert.deepEqual(h.frames[0].json, { type: "voice_ready", sampleRate: 24000, encoding: "pcm16" });

  h.ws.send(Buffer.from([1, 2, 3, 4]), { binary: true });
  await h.waitFor(() => h.sttAudio.length === 1);
  assert.deepEqual([...h.sttAudio[0]], [1, 2, 3, 4]);

  h.fire({ type: "partial", text: "what is two" });
  h.fire({ type: "final", text: "what is two plus two" });
  await h.waitFor(() => h.types().includes("final"));
  await h.waitFor(() => h.frames.filter((f) => f.audio).length >= 4);
  assert.deepEqual(h.goals, ["what is two plus two"]);

  const tr = h.frames.filter((f) => f.json?.type === "transcript").map((f) => [f.json.text, f.json.final]);
  assert.deepEqual(tr, [["what is two", false], ["what is two plus two", true]]);
  const chunks = h.frames.filter((f) => f.json?.type === "speech_chunk").map((f) => f.json.text);
  assert.deepEqual(chunks, ["Four is the answer.", "Anything else?"]);
  // audio of sentence 1 (len 19) arrives before audio of sentence 2 (len 14)
  const firstBytes = h.frames.filter((f) => f.audio).map((f) => f.audio![0]);
  assert.ok(firstBytes.indexOf(19) < firstBytes.indexOf(14));
  await h.close();
});

test("barge-in: speech_started mid-answer flushes audio, announces it, and cancels the run", async () => {
  const h = await harness({ slowAnswer: true });
  h.ws.send(JSON.stringify({ type: "voice_start" }));
  await h.waitFor(() => h.types().includes("voice_ready"));
  h.fire({ type: "final", text: "tell me everything" });
  await h.waitFor(() => h.types().includes("speech_chunk"));
  h.fire({ type: "speech_started" }); // user talks over it
  await h.waitFor(() => h.types().includes("cancelled"));
  const t = h.types();
  assert.ok(t.includes("audio_stop") && t.includes("barge_in"));
  assert.ok(t.indexOf("audio_stop") < t.indexOf("cancelled"));
  const audioBefore = h.frames.filter((f) => f.audio).length;
  await sleep(100);
  assert.equal(h.frames.filter((f) => f.audio).length, audioBefore); // nothing leaks after barge-in
  await h.close();
});

test("a new utterance while a run is active cancels it, then runs the new goal", async () => {
  const h = await harness({ slowAnswer: true });
  h.ws.send(JSON.stringify({ type: "voice_start" }));
  await h.waitFor(() => h.types().includes("voice_ready"));
  h.fire({ type: "final", text: "first question" });
  await h.waitFor(() => h.types().includes("run_start"));
  h.fire({ type: "final", text: "actually, second question" });
  await h.waitFor(() => h.goals.length === 2);
  assert.deepEqual(h.goals, ["first question", "actually, second question"]);
  assert.ok(h.types().includes("cancelled"));
  await h.close();
});

test("voice_start without providers is a clear error; voice_stop closes STT; the time limit ends the session", async () => {
  const none = await harness({ noProviders: true });
  none.ws.send(JSON.stringify({ type: "voice_start" }));
  await none.waitFor(() => none.types().includes("error"));
  assert.match(none.frames.find((f) => f.json?.type === "error")!.json.message, /DEEPGRAM_API_KEY/);
  await none.close();

  const h = await harness();
  h.ws.send(JSON.stringify({ type: "voice_start" }));
  await h.waitFor(() => h.types().includes("voice_ready"));
  h.ws.send(JSON.stringify({ type: "voice_stop" }));
  await h.waitFor(() => h.sttClosed());
  assert.ok(h.types().includes("voice_stopped"));
  h.ws.send(JSON.stringify({ type: "voice_start" })); // can start again
  await h.waitFor(() => h.types().filter((x) => x === "voice_ready").length === 2);
  await h.close();

  const t = await harness({ maxMs: 40 });
  t.ws.send(JSON.stringify({ type: "voice_start" }));
  await t.waitFor(() => t.types().includes("voice_stopped"));
  assert.equal(t.frames.find((f) => f.json?.type === "voice_stopped")!.json.reason, "time limit reached");
  assert.ok(t.sttClosed());
  await t.close();
});

test("audio is ignored without voice_start, and oversized frames close the socket", async () => {
  const h = await harness();
  h.ws.send(Buffer.from([9, 9]), { binary: true });
  await sleep(40);
  assert.equal(h.sttAudio.length, 0);
  const closed = new Promise<number>((r) => h.ws.once("close", (code) => r(code)));
  h.ws.send(Buffer.alloc(300 * 1024), { binary: true });
  assert.equal(await closed, 1009); // message too big
  await h.close();
});
