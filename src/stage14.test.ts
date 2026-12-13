import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { startServer } from "./server.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "s14-"));
const tracesDir = path.join(dir, "traces");
const reportFile = path.join(dir, "last-report.json");
let srv: Awaited<ReturnType<typeof startServer>>;

const line = (o: unknown) => JSON.stringify(o) + "\n";
before(async () => {
  fs.mkdirSync(tracesDir);
  fs.writeFileSync(path.join(tracesDir, "demo_case.jsonl"),
    line({ t: "meta", caseId: "demo_case", provider: "fake/x", recordedAt: "2030-01-01T00:00:00Z", goal: "say hi" }) +
    line({ t: "event", at: 0, event: { type: "run_start", goal: "say hi", provider: "fake/x", agent: "main" } }) +
    line({ t: "event", at: 1, event: { type: "model_start", step: 1, agent: "main" } }) +
    line({ t: "turn", fp: "abc", parts: { sys: "s", tools: "t", msgs: "m" }, turn: { text: "SECRET-TURN-INTERNALS", toolCalls: [], raw: {}, finish: "done" } }) +
    line({ t: "event", at: 2, event: { type: "model_end", step: 1, ms: 5, finish: "done", toolCalls: 0, text: "hi", usage: { inputTokens: 90, outputTokens: 10, costUsd: 0.001 }, agent: "main" } }) +
    line({ t: "event", at: 3, event: { type: "final", text: "hi there", agent: "main" } }));
  fs.writeFileSync(path.join(tracesDir, "demo_case.failed.jsonl"), line({ t: "meta", caseId: "x", provider: "p", recordedAt: "", goal: "failed one" }));
  fs.writeFileSync(path.join(dir, "outside.jsonl"), line({ t: "meta", caseId: "outside", provider: "p", recordedAt: "", goal: "SHOULD NEVER BE SERVED" }));
  fs.writeFileSync(reportFile, JSON.stringify({ generatedAt: "2030-01-02T00:00:00Z", mode: "replay", results: [
    { id: "demo_case", kind: "capability", trials: 1, passed: 1, failures: [], checks: [{ name: "run finished without error", ok: true }, { name: "judge: polite", ok: true }] },
  ] }));
  srv = await startServer({ port: 0, liveVoice: null, tracesDir, reportFile });
});
after(() => srv.close());

function get(p: string, headers: Record<string, string> = {}, method = "GET"): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: srv.port, path: p, method, headers: { host: `127.0.0.1:${srv.port}`, ...headers } }, (res) => {
      let body = ""; res.on("data", (c) => (body += c)); res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    });
    req.on("error", reject); req.end();
  });
}

test("list: one entry per recorded run, merged with the eval report; .failed files are not listed", async () => {
  const r = await get("/api/traces");
  assert.equal(r.status, 200);
  const j = JSON.parse(r.body);
  assert.equal(j.generatedAt, "2030-01-02T00:00:00Z");
  assert.deepEqual(j.cases.map((c: any) => c.id), ["demo_case"]);
  const c = j.cases[0];
  assert.equal(c.goal, "say hi");
  assert.equal(c.passed, true);
  assert.equal(c.tokens, 100);
  assert.equal(c.modelCalls, 1);
  assert.equal(c.final, "hi there");
  assert.equal(c.checks.length, 2);
});

test("detail: ordered events only; the recorded model turns (fingerprints, raw) are not exposed", async () => {
  const j = JSON.parse((await get("/api/traces/demo_case")).body);
  assert.deepEqual(j.events.map((e: any) => e.event.type), ["run_start", "model_start", "model_end", "final"]);
  assert.doesNotMatch(JSON.stringify(j), /SECRET-TURN-INTERNALS|"fp"/);
  assert.equal((await get("/api/traces/nope")).status, 404);
});

test("no path traversal: ids must be [a-z0-9_]+ and only <id>.jsonl inside the traces folder is ever read", async () => {
  for (const p of ["/api/traces/..%2Foutside", "/api/traces/../outside", "/api/traces/demo_case.failed", "/api/traces/%2e%2e%2foutside", "/api/traces/demo_case%00", "/api/traces/%E0%A4%A"]) {
    const r = await get(p);
    assert.ok([404, 500].includes(r.status), `${p} -> ${r.status}`);
    assert.doesNotMatch(r.body, /SHOULD NEVER BE SERVED|failed one/);
    assert.doesNotMatch(r.body, /\/(tmp|var|Users)\//); // no file paths in errors
  }
});

test("Host header must be loopback (DNS-rebinding defence)", async () => {
  assert.equal((await get("/api/traces", { host: "evil.example" })).status, 403);
  assert.equal((await get("/api/traces", { host: `localhost:${srv.port}` })).status, 200);
});

test("CORS: no Origin is fine; an allowed Origin is echoed exactly; any other Origin is refused", async () => {
  const same = await get("/api/traces", { origin: `http://localhost:${srv.port}` });
  assert.equal(same.status, 200);
  assert.equal(same.headers["access-control-allow-origin"], `http://localhost:${srv.port}`);
  const evil = await get("/api/traces", { origin: "https://evil.example" });
  assert.equal(evil.status, 403);
  assert.equal(evil.headers["access-control-allow-origin"], undefined);
  assert.equal((await get("/api/traces")).headers["access-control-allow-origin"], undefined);
});

test("preflight answers private-network requests only for allowed origins; the API is read-only", async () => {
  const pre = await get("/api/traces", { origin: `http://127.0.0.1:${srv.port}`, "access-control-request-method": "GET", "access-control-request-private-network": "true" }, "OPTIONS");
  assert.equal(pre.status, 204);
  assert.equal(pre.headers["access-control-allow-private-network"], "true");
  assert.equal((await get("/api/traces", { origin: "https://evil.example", "access-control-request-private-network": "true" }, "OPTIONS")).status, 403);
  for (const m of ["POST", "PUT", "DELETE"]) assert.equal((await get("/api/traces", {}, m)).status, 405);
  assert.equal((await get("/api/unknown")).status, 404);
});

test("missing or corrupt report file: the list still works, just without pass/fail", async () => {
  fs.writeFileSync(reportFile, "{not json");
  const j = JSON.parse((await get("/api/traces")).body);
  assert.equal(j.cases[0].passed, undefined);
  assert.equal(j.cases[0].tokens, 100);
});
