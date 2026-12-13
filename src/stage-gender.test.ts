import test from "node:test";
import assert from "node:assert/strict";
import { parseGender, type Tts } from "./voice/tts.js";
import { SpeechPlayer } from "./voice/live.js";

test("parseGender accepts only female/male", () => {
  assert.equal(parseGender("male"), "male");
  assert.equal(parseGender("female"), "female");
  for (const bad of ["MALE", "", "x", 1, null, undefined, { a: 1 }]) assert.equal(parseGender(bad), undefined);
});

test("the chosen gender reaches the TTS provider", async () => {
  const seen: unknown[] = [];
  const tts: Tts = { sampleRate: 24000, async *stream(_t, _s, g) { seen.push(g); yield new Uint8Array(4); } };
  const p = new SpeechPlayer(tts, () => {}, () => {}, "male");
  p.enqueue("Hello there.");
  while (p.busy && seen.length === 0) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(seen, ["male"]);
});
