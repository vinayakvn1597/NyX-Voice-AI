import { test } from "node:test";
import assert from "node:assert/strict";
import { ToolRegistry, validateArgs, MAX_OUTPUT_CHARS } from "./registry.js";
import { withRetry, isRetryable } from "./retry.js";
import { registry } from "./tools.js";

const call = (name: string, args: any = {}, extra: any = {}) => ({ id: "c1", name, args, ...extra });

test("unknown tool lists available tools", async () => {
  const r = await registry.execute(call("nope"));
  assert.equal(r.isError, true);
  assert.match(r.output, /Available tools: calculate, read_file, get_time/);
});

test("missing / wrong-typed / unknown args are rejected before running", async () => {
  assert.match((await registry.execute(call("calculate", {}))).output, /missing required argument 'expression'/);
  assert.match((await registry.execute(call("calculate", { expression: 5 }))).output, /must be string, got number/);
  assert.match((await registry.execute(call("calculate", { expression: "1", x: 1 }))).output, /unknown argument 'x'/);
});

test("bad JSON arguments from the provider are reported", async () => {
  const r = await registry.execute(call("calculate", {}, { argsError: "Unexpected token" }));
  assert.match(r.output, /could not parse arguments/);
});

test("tool exceptions become error results, not crashes", async () => {
  assert.equal((await registry.execute(call("calculate", { expression: "process.exit()" }))).isError, true);
  assert.equal((await registry.execute(call("read_file", { path: "../package.json" }))).output, "path is outside the workspace");
  assert.equal((await registry.execute(call("calculate", { expression: "1/0" }))).isError, true);
});

test("happy paths", async () => {
  assert.equal((await registry.execute(call("calculate", { expression: "18500+3*4200+4*1500" }))).output, "37100");
  assert.match((await registry.execute(call("read_file", { path: "notes.txt" }))).output, /Trip budget/);
  assert.match((await registry.execute(call("get_time", { timezone: "Asia/Kolkata" }))).output, /20\d\d/);
  assert.equal((await registry.execute(call("get_time", { timezone: "Mars/Base" }))).isError, true);
});

test("slow tools time out; big outputs are truncated", async () => {
  const r = new ToolRegistry()
    .register({ name: "slow", description: "", parameters: { type: "object", properties: {} }, timeoutMs: 30, run: () => new Promise((res) => setTimeout(() => res("late"), 500)) })
    .register({ name: "big", description: "", parameters: { type: "object", properties: {} }, run: () => "x".repeat(MAX_OUTPUT_CHARS * 3) });
  assert.match((await r.execute(call("slow"))).output, /timed out after 30ms/);
  const big = await r.execute(call("big"));
  assert.match(big.output, /truncated 8000 more characters/);
  assert.ok(big.output.length < MAX_OUTPUT_CHARS + 100);
});

test("duplicate registration throws", () => {
  const r = new ToolRegistry().register({ name: "a", description: "", parameters: {}, run: () => "" });
  assert.throws(() => r.register({ name: "a", description: "", parameters: {}, run: () => "" }), /already registered/);
});

test("validateArgs handles integers", () => {
  const schema = { properties: { n: { type: "integer" } }, required: ["n"] };
  assert.equal(validateArgs(schema, { n: 3 }), null);
  assert.match(validateArgs(schema, { n: 3.5 })!, /must be integer/);
});

test("retry: transient errors retry then succeed; permanent errors do not", async () => {
  let n = 0;
  const delays: number[] = [];
  const ok = await withRetry(async () => { if (++n < 3) throw Object.assign(new Error("rate"), { status: 429 }); return "ok"; },
    { sleep: async (ms) => { delays.push(ms); } });
  assert.equal(ok, "ok"); assert.equal(n, 3); assert.equal(delays.length, 2); assert.ok(delays[1] > delays[0]);

  let m = 0;
  await assert.rejects(withRetry(async () => { m++; throw Object.assign(new Error("bad key"), { status: 401 }); }, { sleep: async () => {} }));
  assert.equal(m, 1);

  let k = 0;
  await assert.rejects(withRetry(async () => { k++; throw Object.assign(new Error("down"), { status: 503 }); }, { retries: 2, sleep: async () => {} }));
  assert.equal(k, 3); // 1 try + 2 retries
  assert.equal(isRetryable(Object.assign(new Error(), { status: 400 })), false);
});
