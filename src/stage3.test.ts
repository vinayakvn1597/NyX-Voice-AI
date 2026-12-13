import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import WebSocket from "ws";
import { startServer } from "./server.js";
import { runAgent } from "./loop.js";
import type { Provider, Turn } from "./provider.js";
import type { AgentEvent } from "./events.js";

// A scripted "model": step 1 asks for a tool, step 2 answers. No network involved.
function scripted(): Provider {
  let n = 0;
  return {
    name: "fake/scripted",
    async generate(): Promise<Turn> {
      n++;
      if (n === 1)
        return { text: "", finish: "tool_use", raw: {}, toolCalls: [{ id: "t1", name: "calculate", args: { expression: "6*7" } }] };
      return { text: "The answer is 42.", finish: "done", raw: {}, toolCalls: [] };
    },
  };
}

// A model that never answers until aborted — to test Stop.
function hanging(): Provider {
  return {
    name: "fake/hanging",
    generate: ({ signal }) =>
      new Promise((_, reject) => {
        signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      }),
  };
}

function client(port: number, origin?: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, origin ? { origin } : undefined);
  const events: any[] = [];
  ws.on("message", (m) => events.push(JSON.parse(m.toString())));
  const open = new Promise<void>((res, rej) => { ws.once("open", () => res()); ws.once("error", rej); });
  const waitFor = async (type: string) => {
    for (let i = 0; i < 200; i++) { const e = events.find((x) => x.type === type); if (e) return e; await new Promise((r) => setTimeout(r, 10)); }
    throw new Error(`timed out waiting for '${type}'; got ${events.map((e) => e.type)}`);
  };
  return { ws, events, open, waitFor };
}

test("runAgent emits the full event sequence", async () => {
  const seen: AgentEvent[] = [];
  const out = await runAgent("what is 6*7", { provider: scripted(), emit: (e) => seen.push(e) });
  assert.equal(out, "The answer is 42.");
  assert.deepEqual(seen.map((e) => e.type), ["run_start", "model_start", "model_end", "tool_start", "tool_end", "model_start", "model_end", "final"]);
  const toolEnd = seen.find((e) => e.type === "tool_end") as any;
  assert.equal(toolEnd.output, "42");
});

let srv: Awaited<ReturnType<typeof startServer>>;
let hangSrv: Awaited<ReturnType<typeof startServer>>;
before(async () => {
  srv = await startServer({ port: 0, provider: scripted() });
  hangSrv = await startServer({ port: 0, provider: hanging() });
});
after(async () => { await srv.close(); await hangSrv.close(); });

test("server streams numbered events over WebSocket", async () => {
  const c = client(srv.port); await c.open;
  c.ws.send(JSON.stringify({ type: "run", goal: "6*7?" }));
  const final = await c.waitFor("final");
  assert.equal(final.text, "The answer is 42.");
  assert.deepEqual(c.events.map((e) => e.seq), c.events.map((_, i) => i + 1)); // 1,2,3…
  assert.ok(c.events.every((e) => typeof e.ts === "number"));
  c.ws.close();
});

test("server rejects bad input without crashing", async () => {
  const c = client(srv.port); await c.open;
  c.ws.send("not json");
  c.ws.send(JSON.stringify({ type: "run", goal: "" }));
  c.ws.send(JSON.stringify({ type: "run", goal: "x".repeat(2001) }));
  c.ws.send(JSON.stringify({ type: "nope" }));
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(c.events.length, 4);
  assert.ok(c.events.every((e) => e.type === "error"));
  c.ws.close();
});

test("cross-site WebSocket from a foreign Origin is refused", async () => {
  const evil = client(srv.port, "https://evil.example");
  await assert.rejects(evil.open);
  const own = client(srv.port, `http://localhost:${srv.port}`);
  await own.open; own.ws.close();
});

test("cancel aborts a run in flight", async () => {
  const c = client(hangSrv.port); await c.open;
  c.ws.send(JSON.stringify({ type: "run", goal: "take forever" }));
  await c.waitFor("model_start");
  c.ws.send(JSON.stringify({ type: "cancel" }));
  await c.waitFor("cancelled");
  assert.ok(!c.events.some((e) => e.type === "error"));
  c.ws.close();
});

test("closing the socket aborts the run (no wasted spend)", async () => {
  let aborted = false;
  const probe: Provider = {
    name: "fake/probe",
    generate: ({ signal }) => new Promise((_, rej) => signal?.addEventListener("abort", () => { aborted = true; rej(new Error("aborted")); })),
  };
  const s = await startServer({ port: 0, provider: probe });
  const c = client(s.port); await c.open;
  c.ws.send(JSON.stringify({ type: "run", goal: "x" }));
  await c.waitFor("model_start");
  c.ws.close();
  for (let i = 0; i < 100 && !aborted; i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(aborted);
  await s.close();
});
