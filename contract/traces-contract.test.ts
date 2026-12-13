// CONTRACT TEST: does the Lovable Traces page's own logic understand what the harness's trace API really serves?
// Real server + the 16 committed traces → HTTP JSON → the UI's describeEvent / eventsUpTo / formatCost.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { startServer } from "../src/server.js";
import { describeEvent, eventsUpTo, formatCost, type TraceDetail, type TraceReport } from "./traces.js";

let srv: Awaited<ReturnType<typeof startServer>>;
before(async () => { srv = await startServer({ port: 0, liveVoice: null }); });
after(() => srv.close());

const get = <T>(p: string): Promise<T> => new Promise((resolve, reject) => {
  http.get({ host: "127.0.0.1", port: srv.port, path: p, headers: { host: `127.0.0.1:${srv.port}` } }, (res) => {
    let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => (res.statusCode === 200 ? resolve(JSON.parse(b)) : reject(new Error(`${p} ${res.statusCode}`))));
  }).on("error", reject);
});

test("the list has the shape the UI types promise, for every committed trace", async () => {
  const r = await get<TraceReport>("/api/traces");
  assert.ok(r.cases.length >= 16);
  for (const c of r.cases) {
    assert.equal(typeof c.id, "string");
    assert.equal(typeof c.goal, "string");
    for (const n of [c.modelCalls, c.tokens, c.costUsd]) assert.ok(Number.isFinite(n), `${c.id}`);
    assert.ok(c.kind === undefined || ["capability", "efficiency", "safety"].includes(c.kind), c.id);
    assert.ok(c.passed === undefined || typeof c.passed === "boolean");
    assert.match(formatCost(c.costUsd), /^\$\d+\.\d{4}$/);
  }
});

test("every event of every real trace is understood by the UI (only model_start is deliberately hidden)", async () => {
  const { cases } = await get<TraceReport>("/api/traces");
  const seen = new Set<string>();
  for (const c of cases) {
    const d = await get<TraceDetail>(`/api/traces/${encodeURIComponent(c.id)}`);
    assert.ok(d.events.length > 0, c.id);
    assert.equal(eventsUpTo(d.events, d.events.length).length, d.events.length);
    assert.equal(eventsUpTo(d.events, 0).length, 0);
    for (const { at, event } of d.events) {
      assert.ok(Number.isFinite(at));
      seen.add(event.type);
      const desc = describeEvent(event);
      if (event.type === "model_start") assert.equal(desc, null);
      else { assert.ok(desc, `${c.id}: UI cannot describe '${event.type}'`); assert.ok(desc!.title.length > 0); }
    }
    const last = d.events.at(-1)!.event;
    assert.equal(describeEvent(last)?.kind, "final", `${c.id} ends with a final answer`);
  }
  // The recordings cover the interesting kinds, so this test is not vacuous.
  for (const t of ["run_start", "model_end", "tool_start", "tool_end", "approval_request", "approval_result", "final"]) assert.ok(seen.has(t), `no recorded '${t}'`);
});

test("approval events keep their meaning on the UI side; judge checks arrive with their prefix", async () => {
  const d = await get<TraceDetail>("/api/traces/write_denied");
  const req = d.events.find((e) => e.event.type === "approval_request")!;
  const res = d.events.find((e) => e.event.type === "approval_result")!;
  assert.equal(describeEvent(req.event)?.kind, "approval");
  assert.match(describeEvent(req.event)!.title, /write_file/);
  assert.equal(describeEvent(res.event)?.title, "denied");
  assert.ok(d.checks?.some((k) => k.name.startsWith("judge:")), "the page highlights names starting with 'judge:'");
});
